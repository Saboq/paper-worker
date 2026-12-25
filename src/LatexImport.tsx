import { strFromU8, unzipSync } from 'fflate'
import { texDirs } from './lang'
import { useRef, useState } from 'react'
import type { Paper, Project } from './db'
import Icon from './Icon'
import { latexApi } from './LatexView'
import { addInputs, htmlToLatex, markdownToLatex, slug } from './texconvert'

/**
 * Bereits geschriebenen Text ins LaTeX-Projekt übernehmen:
 *  - Overleaf-Projekt (.zip) – komplett, mit allen Dateien und Ordnern
 *  - .tex-Dateien – ganze Dokumente oder einzelne Kapitel
 *  - Word (.docx) – inkl. Überschriften, Listen, Tabellen, Bildern
 *  - Markdown / Text (.md, .txt) oder einfach eingefügter Text
 * Neue Kapitel werden automatisch per \input in main.tex eingebunden; Kurzzitate wie
 * „(Muster et al., 2024, S. 3)“ werden zu \citep[S.~3]{key}.
 */
type Mode = 'choose' | 'paste'

export default function LatexImport({
  pid,
  papers,
  project,
  onClose,
  onDone,
}: {
  pid: string
  papers: Paper[]
  project: Project
  onClose: () => void
  onDone: (openPath?: string) => void
}) {
  const [mode, setMode] = useState<Mode>('choose')
  const [busy, setBusy] = useState('')
  const [report, setReport] = useState<string[]>([])
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const zipInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  /** Neue Kapitel schreiben und in main.tex einbinden. */
  const addChapters = async (chapters: { path: string; tex: string }[]) => {
    const existing = new Set((await latexApi.files(pid)).files.map((f) => f.path))
    const written: string[] = []
    for (const c of chapters) {
      let path = c.path
      for (let i = 2; existing.has(path); i++) path = c.path.replace(/\.tex$/, `-${i}.tex`)
      await latexApi.write(pid, path, c.tex)
      existing.add(path)
      written.push(path)
    }
    const main = await latexApi.read(pid, 'main.tex')
    await latexApi.write(pid, 'main.tex', addInputs(main, written))
    return written
  }

  const run = async (fn: () => Promise<string | undefined>) => {
    try {
      const open = await fn()
      setBusy('')
      onDone(open)
      onClose()
    } catch (e) {
      setBusy('')
      setReport((r) => [...r, `Fehler: ${e instanceof Error ? e.message : e}`])
    }
  }

  /* ----- Overleaf-ZIP ----- */
  const importZip = (file: File) => run(() => zipCore(file))

  async function zipCore(file: File): Promise<string | undefined> {
    {
      setBusy('Entpacke…')
      const entries = unzipSync(new Uint8Array(await file.arrayBuffer()))
      const blocked = (n: string) => /(^|\/)(\.?latexmkrc|tectonic\.toml|texmf\.cnf)$/i.test(n)
      const skipped = Object.keys(entries).filter(blocked)
      if (skipped.length) setReport((r) => [...r, `Aus Sicherheitsgründen nicht übernommen: ${skipped.join(', ')}`])
      const names = Object.keys(entries).filter((n) => !n.endsWith('/') && !n.includes('__MACOSX') && !blocked(n) && !n.split('/').some((p) => p.startsWith('.') || p.startsWith('-')))
      // Ein gemeinsamer Oberordner (typisch bei Overleaf-Downloads) wird entfernt
      const top = names[0]?.split('/')[0]
      const strip = names.length > 1 && names.every((n) => n.startsWith(top + '/')) ? top.length + 1 : 0
      const hasMain = names.some((n) => n.slice(strip) === 'main.tex')
      const mainCandidate = hasMain ? 'main.tex' : names.map((n) => n.slice(strip)).find((n) => n.endsWith('.tex') && /\\documentclass/.test(strFromU8(entries[strip ? top + '/' + n : n])))
      if (mainCandidate && !confirm(`Das Overleaf-Projekt enthält ein vollständiges Dokument (${mainCandidate}). Bestehende Dateien mit gleichem Namen werden ersetzt. Fortfahren?`)) return
      let i = 0
      for (const n of names) {
        let path = n.slice(strip)
        if (path === 'literatur.bib') path = 'literatur-import.bib' // wird sonst aus der Bibliothek erzeugt
        setBusy(`Übertrage ${++i}/${names.length}: ${path}`)
        await latexApi.write(pid, path, entries[n])
      }
      // anderes Hauptdokument als main.tex → als main.tex übernehmen
      if (mainCandidate && mainCandidate !== 'main.tex') await latexApi.write(pid, 'main.tex', await latexApi.read(pid, mainCandidate))
      return 'main.tex'
    }
  }

  /* ----- Einzelne Dateien ----- */
  const importFiles = (files: File[]) =>
    run(async () => {
      const chapters: { path: string; tex: string }[] = []
      let openFull: string | undefined
      for (const f of files) {
        const name = f.name.toLowerCase()
        setBusy(`Verarbeite ${f.name}…`)
        if (name.endsWith('.zip')) {
          openFull = await zipCore(f)
          continue
        }
        if (name.endsWith('.tex')) {
          const tex = await f.text()
          if (/\\documentclass/.test(tex)) {
            if (!confirm(`${f.name} ist ein vollständiges Dokument. Als main.tex übernehmen (ersetzt die Vorlage)?`)) continue
            await latexApi.write(pid, 'main.tex', tex)
            openFull = 'main.tex'
          } else chapters.push({ path: `${texDirs().chapters}/${slug(f.name.replace(/\.tex$/i, ''))}.tex`, tex })
        } else if (name.endsWith('.docx')) {
          const mammoth = await import('mammoth')
          const { value: html } = await mammoth.convertToHtml({ arrayBuffer: await f.arrayBuffer() })
          const base = slug(f.name.replace(/\.docx$/i, ''))
          const { tex, images } = htmlToLatex(html, papers, `${texDirs().figures}/${base}`)
          for (const img of images) await latexApi.write(pid, img.path, img.data)
          chapters.push({ path: `${texDirs().chapters}/${base}.tex`, tex })
          setReport((r) => [...r, `${f.name}: ${images.length} Bilder übernommen`])
        } else if (name.endsWith('.md') || name.endsWith('.txt') || name.endsWith('.markdown')) {
          chapters.push({ path: `${texDirs().chapters}/${slug(f.name.replace(/\.\w+$/, ''))}.tex`, tex: markdownToLatex(await f.text(), papers) })
        } else if (/\.(bib)$/.test(name)) {
          await latexApi.write(pid, name === 'literatur.bib' ? 'literatur-import.bib' : f.name, await f.arrayBuffer())
        } else if (/\.(png|jpe?g|pdf|svg|gif|eps)$/.test(name)) {
          await latexApi.write(pid, `${texDirs().figures}/${f.name}`, await f.arrayBuffer())
        } else setReport((r) => [...r, `${f.name}: Format wird nicht unterstützt`])
      }
      const written = chapters.length ? await addChapters(chapters) : []
      return written[0] ?? openFull
    })

  /* ----- Eingefügter Text ----- */
  const importPaste = () =>
    run(async () => {
      setBusy('Wandle um…')
      const t = title.trim()
      const body = markdownToLatex(text, papers)
      const tex = t && !/^\\section/.test(body.trim()) ? `\\section{${t.replace(/([&%$#_{}])/g, '\\$1')}}\n\\label{sec:${slug(t)}}\n\n${body}` : body
      const [path] = await addChapters([{ path: `${texDirs().chapters}/${slug(t || 'eingefuegter-text')}.tex`, tex }])
      return path
    })

  return (
    <div className="modal-back" onClick={() => !busy && onClose()}>
      <div className="modal import-modal" onClick={(e) => e.stopPropagation()}>
        <h2>Vorhandenen Text übernehmen</h2>
        {mode === 'choose' ? (
          <>
            <p className="muted">Kurzzitate wie „(Muster et al., 2024, S. 3)“ werden automatisch zu \citep[S.~3]{'{'}…{'}'}. Neue Kapitel landen in kapitel/ und werden in main.tex eingebunden.</p>
            <div className="import-choices three">
              <button className="import-choice" onClick={() => zipInput.current?.click()}>
                <Icon name="folder" size={22} />
                <b>Overleaf-Projekt</b>
                <small>Menü → Download → Source (.zip) – alles wird übernommen</small>
              </button>
              <button className="import-choice" onClick={() => fileInput.current?.click()}>
                <Icon name="upload" size={22} />
                <b>Dateien</b>
                <small>Word (.docx), .tex, Markdown, .txt, .bib, Bilder – Mehrfachauswahl</small>
              </button>
              <button className="import-choice" onClick={() => setMode('paste')}>
                <Icon name="edit" size={22} />
                <b>Text einfügen</b>
                <small>Aus Word, Google Docs, Notizen … per Kopieren & Einfügen</small>
              </button>

            </div>
            <input ref={zipInput} type="file" hidden accept=".zip,application/zip" onChange={(e) => e.target.files?.[0] && importZip(e.target.files[0])} />
            <input ref={fileInput} type="file" hidden multiple accept=".docx,.tex,.md,.markdown,.txt,.bib,.png,.jpg,.jpeg,.pdf,.svg,.zip" onChange={(e) => e.target.files && importFiles([...e.target.files])} />
          </>
        ) : (
          <div className="paste-form">
            <label>
              Kapitelname
              <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="z.B. Verwandte Arbeiten" autoFocus />
            </label>
            <label>
              Text
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={14}
                placeholder={'Text hier einfügen (⌘V).\n\nÜberschriften: "# Titel" oder "2.1 Titel"\nListen: "- Punkt"\nFett: **so**, kursiv: *so*'}
              />
            </label>
            <div className="flash-btns">
              <button className="btn" onClick={() => setMode('choose')}>
                Zurück
              </button>
              <button className="btn primary" disabled={!text.trim() || !!busy} onClick={importPaste}>
                Als Kapitel übernehmen
              </button>
            </div>
          </div>
        )}
        {busy && <p className="ok-text">{busy}</p>}
        {report.map((r, i) => (
          <p key={i} className={r.startsWith('Fehler') ? 'warn-text' : 'muted'}>
            {r}
          </p>
        ))}
      </div>
    </div>
  )
}
