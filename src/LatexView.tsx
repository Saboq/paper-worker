import { autocompletion, snippetCompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete'
import { locale, t as tx, texDirs } from './lang'
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import { tags as t } from '@lezer/highlight'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint'
import { EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { useCallback, useEffect, useRef, useState } from 'react'
import { citeInline, citeKey } from './cite'
import { colorOf } from './colors'
import { db, type Annotation, type Paper, type Project } from './db'
import { graphicTitle, graphicToLatex, useGraphics } from './Graphics'
import Icon from './Icon'
import Tabs from './Tabs'
import LatexImport from './LatexImport'
import { useLiveQuery } from './live'
import { openPdf } from './pdf'
import { slug, texEscape } from './texconvert'

/* ---------------- Server-API ---------------- */

interface FileEntry {
  path: string
  size: number
  text: boolean
  mtime: number
}
interface Issue {
  file: string
  line: number
  message: string
  level: 'error' | 'warning'
}
interface CompileResult {
  ok: boolean
  engine: string
  ms: number
  issues: Issue[]
  log: string
  hasPdf: boolean
}

const base = (pid: string) => `/api/latex/${pid}`
const jsonHeaders = { 'Content-Type': 'application/json' }
async function ok<T>(r: Response): Promise<T> {
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `${r.status}`)
  return r.json()
}
/** Zuletzt gesehener Stand je Datei – der Server lehnt Speichern ab, wenn er veraltet ist. */
const versions = new Map<string, string>()
const queues = new Map<string, Promise<unknown>>()
const fileUrl = (pid: string, path: string) => `${base(pid)}/file?path=${encodeURIComponent(path)}`

export class Conflict extends Error {}

async function readFile(pid: string, path: string) {
  const r = await fetch(fileUrl(pid, path))
  if (!r.ok) throw new Error('Datei nicht lesbar')
  versions.set(fileUrl(pid, path), r.headers.get('X-Version') ?? '')
  return r.text()
}

async function putFile(pid: string, path: string, data: string | Uint8Array | ArrayBuffer): Promise<unknown> {
  const url = fileUrl(pid, path)
  const seen = versions.get(url)
  const r = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', ...(seen ? { 'X-Base-Version': seen } : {}) }, body: data as BodyInit })
  if (r.status === 409) {
    // Nichts geht verloren: die eigene Fassung landet als Kopie neben der Datei
    const time = new Date().toLocaleTimeString(locale()).replaceAll(':', '-')
    const copy = path.replace(/(\.[^./]*)?$/, `.konflikt-${time}$1`)
    await putFile(pid, copy, data)
    alert(`„${path}“ wurde inzwischen von jemand anderem geändert. Deine Fassung liegt als „${copy}“ daneben; geöffnet wird die neue Fassung.`)
    throw new Conflict()
  }
  const res = await ok<{ version: string }>(r)
  versions.set(url, res.version)
  return res
}
export const latexApi = {
  files: (pid: string) => fetch(`${base(pid)}/files`).then((r) => ok<{ files: FileEntry[]; engine: string | null; exists: boolean }>(r)),
  init: (pid: string, title: string) => fetch(`${base(pid)}/init`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ title }) }).then(ok),
  read: readFile,
  // nacheinander je Datei, sonst hielte sich das Autospeichern selbst für einen Konflikt
  write: (pid: string, path: string, data: string | Uint8Array | ArrayBuffer) => {
    const next = (queues.get(fileUrl(pid, path)) ?? Promise.resolve()).catch(() => {}).then(() => putFile(pid, path, data))
    queues.set(fileUrl(pid, path), next)
    return next
  },
  remove: (pid: string, path: string) => fetch(`${base(pid)}/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' }).then(ok),
  rename: (pid: string, from: string, to: string) => fetch(`${base(pid)}/rename`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ from, to }) }).then(ok),
  compile: (pid: string) => fetch(`${base(pid)}/compile`, { method: 'POST', headers: jsonHeaders, body: '{}' }).then((r) => ok<CompileResult>(r)),
  forward: (pid: string, file: string, line: number) => fetch(`${base(pid)}/forward?file=${encodeURIComponent(file)}&line=${line}`).then((r) => ok<{ page: number; x: number; y: number; w: number; h: number } | null>(r)),
  inverse: (pid: string, page: number, x: number, y: number) => fetch(`${base(pid)}/inverse?page=${page}&x=${x}&y=${y}`).then((r) => ok<{ file: string; line: number } | null>(r)),
}

/** Syntaxfarben über CSS-Variablen – passen sich hell/dunkel automatisch an. */
const TEX_COLORS = HighlightStyle.define([
  { tag: [t.tagName, t.keyword], color: 'var(--cm-cmd)' },
  { tag: [t.atom, t.typeName, t.className, t.labelName], color: 'var(--cm-env)' },
  { tag: [t.bracket, t.brace, t.squareBracket], color: 'var(--cm-brace)' },
  { tag: t.comment, color: 'var(--cm-comment)', fontStyle: 'italic' },
  { tag: [t.string, t.number, t.special(t.variableName)], color: 'var(--cm-math)' },
  { tag: t.heading, fontWeight: '700' },
])

/* ---------------- Autovervollständigung ---------------- */

const commands = (): Completion[] => [
  snippetCompletion(`\\section{\${${tx('Titel', 'Title')}}}\n\\label{sec:\${}}`, { label: '\\section', detail: tx('Abschnitt', 'Section') }),
  snippetCompletion(`\\subsection{\${${tx('Titel', 'Title')}}}`, { label: '\\subsection', detail: tx('Unterabschnitt', 'Subsection') }),
  snippetCompletion(`\\subsubsection{\${${tx('Titel', 'Title')}}}`, { label: '\\subsubsection' }),
  snippetCompletion('\\citep{${}}', { label: '\\citep', detail: tx('(Autor, Jahr)', '(Author, year)') }),
  snippetCompletion('\\citet{${}}', { label: '\\citet', detail: tx('Autor (Jahr)', 'Author (year)') }),
  snippetCompletion(`\\citep[${tx('S.', 'p.')}~\${}]{\${}}`, { label: `\\citep[${tx('S.', 'p.')}]`, detail: tx('mit Seitenzahl', 'with page number') }),
  snippetCompletion('\\enquote{${}}', { label: '\\enquote', detail: tx('„Zitat“', '“Quote”') }),
  snippetCompletion('\\emph{${}}', { label: '\\emph' }),
  snippetCompletion('\\textbf{${}}', { label: '\\textbf' }),
  snippetCompletion('\\ref{${}}', { label: '\\ref' }),
  snippetCompletion('\\label{${}}', { label: '\\label' }),
  snippetCompletion('\\footnote{${}}', { label: '\\footnote' }),
  snippetCompletion('\\input{${}}', { label: '\\input' }),
  snippetCompletion('\\begin{itemize}\n  \\item ${}\n\\end{itemize}', { label: '\\begin{itemize}', detail: tx('Aufzählung', 'Bullet list') }),
  snippetCompletion('\\begin{enumerate}\n  \\item ${}\n\\end{enumerate}', { label: '\\begin{enumerate}', detail: tx('Nummerierung', 'Numbered list') }),
  snippetCompletion('\\begin{quote}\n  ${}\n\\end{quote}', { label: '\\begin{quote}' }),
  snippetCompletion('\\begin{figure}[ht]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${}}\n  \\caption{${}}\n  \\label{fig:${}}\n\\end{figure}', { label: '\\begin{figure}', detail: tx('Abbildung', 'Figure') }),
  snippetCompletion('\\begin{table}[ht]\n  \\centering\n  \\begin{tabular}{${ll}}\n    \\toprule\n    ${} \\\\\\\\\n    \\midrule\n    \\bottomrule\n  \\end{tabular}\n  \\caption{${}}\n\\end{table}', { label: '\\begin{table}', detail: tx('Tabelle', 'Table') }),
  snippetCompletion('\\begin{equation}\n  ${}\n\\end{equation}', { label: '\\begin{equation}' }),
]

function makeCompletion(papers: () => Paper[], labels: () => string[]) {
  return (ctx: CompletionContext) => {
    const cite = ctx.matchBefore(/\\(?:cite[pt]?|citeauthor|citeyear|parencite|textcite)\*?(?:\[[^\]]*\])*\{[^}]*/)
    if (cite) {
      const start = cite.from + Math.max(cite.text.lastIndexOf('{'), cite.text.lastIndexOf(',')) + 1
      return {
        from: start,
        options: papers().map((p) => ({ label: citeKey(p), detail: citeInline(p), info: p.title, type: 'text' })),
        validFor: /^[\w:-]*$/,
      }
    }
    const ref = ctx.matchBefore(/\\(?:ref|eqref|autoref|cref|pageref)\{[^}]*/)
    if (ref) return { from: ref.from + ref.text.indexOf('{') + 1, options: labels().map((l) => ({ label: l, type: 'variable' })) }
    const cmd = ctx.matchBefore(/\\[a-zA-Z{]*/)
    if (cmd && (cmd.text.length > 1 || ctx.explicit)) return { from: cmd.from, options: commands() }
    return null
  }
}

/* ---------------- Hauptansicht ---------------- */

export default function LatexView({ project, papers }: { project: Project; papers: Paper[] }) {
  const pid = project.id
  const [files, setFiles] = useState<FileEntry[] | null>(null)
  const [engine, setEngine] = useState<string | null>(null)
  const [current, setCurrent] = useState('main.tex')
  const [result, setResult] = useState<CompileResult | null>(null)
  const [compiling, setCompiling] = useState(false)
  const [pdfVersion, setPdfVersion] = useState(0)
  const [leftTab, setLeftTab] = useState<'files' | 'lib'>('files')
  const [importOpen, setImportOpen] = useState(false)
  const [showLog, setShowLog] = useState(false)
  const [saved, setSaved] = useState(true)
  const [highlight, setHighlight] = useState<{ page: number; x: number; y: number; w: number; h: number; at: number } | null>(null)
  const allPapers = useLiveQuery(() => db.papers.toArray(), []) ?? papers
  const layout = useLayout()

  const editorEl = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const states = useRef(new Map<string, EditorState>())
  const texts = useRef(new Map<string, string>()) // zuletzt bekannte Inhalte (für \label-Suche)
  const saveTimer = useRef(0)
  const currentRef = useRef(current)
  currentRef.current = current
  const papersRef = useRef(allPapers)
  papersRef.current = allPapers
  const issuesRef = useRef<Issue[]>([])

  const refresh = useCallback(async () => {
    const r = await latexApi.files(pid)
    setFiles(r.exists ? r.files : [])
    setEngine(r.engine)
    return r
  }, [pid])

  useEffect(() => {
    refresh()
  }, [refresh])

  /* ----- Speichern ----- */
  const saveNow = useCallback(async () => {
    clearTimeout(saveTimer.current)
    const v = view.current
    if (!v) return
    const text = v.state.doc.toString()
    const path = currentRef.current
    if (texts.current.get(path) === text) return setSaved(true)
    try {
      await latexApi.write(pid, path, text)
      texts.current.set(path, text)
    } catch (e) {
      if (!(e instanceof Conflict)) throw e
      const fresh = await latexApi.read(pid, path)
      texts.current.set(path, fresh)
      if (currentRef.current === path) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: fresh } })
      await refresh()
    }
    setSaved(true)
  }, [pid, refresh])

  const labels = useCallback(() => {
    const out = new Set<string>()
    for (const t of texts.current.values()) for (const m of t.matchAll(/\\label\{([^}]+)\}/g)) out.add(m[1])
    return [...out].sort()
  }, [])

  /* ----- Diagnosen (Fehler an der Zeile) ----- */
  const applyDiagnostics = useCallback(() => {
    const v = view.current
    if (!v) return
    const doc = v.state.doc
    const diags: Diagnostic[] = issuesRef.current
      .filter((i) => i.line > 0 && (i.file === currentRef.current || (!i.file && currentRef.current === 'main.tex')))
      .filter((i) => i.line <= doc.lines)
      .map((i) => {
        const l = doc.line(i.line)
        return { from: l.from, to: l.to, severity: i.level, message: i.message, source: 'LaTeX' }
      })
    v.dispatch(setDiagnostics(v.state, diags))
  }, [])

  /* ----- Kompilieren ----- */
  const compile = useCallback(async () => {
    await saveNow()
    setCompiling(true)
    try {
      const r = await latexApi.compile(pid)
      setResult(r)
      issuesRef.current = r.issues
      applyDiagnostics()
      if (r.hasPdf) setPdfVersion((v) => v + 1)
    } catch (e) {
      setResult({ ok: false, engine: '', ms: 0, hasPdf: false, log: String(e), issues: [{ file: '', line: 0, level: 'error', message: String(e) }] })
    } finally {
      setCompiling(false)
    }
  }, [pid, saveNow, applyDiagnostics])

  /* ----- Quelltext → PDF (⌘J) ----- */
  const syncForward = useCallback(async () => {
    const v = view.current
    if (!v) return
    const line = v.state.doc.lineAt(v.state.selection.main.head).number
    const r = await latexApi.forward(pid, currentRef.current, line).catch(() => null)
    if (r) setHighlight({ ...r, at: Date.now() })
  }, [pid])

  /* ----- Datei öffnen ----- */
  const openFile = useCallback(
    async (path: string, line?: number) => {
      const v = view.current
      if (!v) return
      if (path !== currentRef.current) {
        await saveNow()
        states.current.set(currentRef.current, v.state)
        let st = states.current.get(path)
        if (!st) {
          const text = await latexApi.read(pid, path)
          texts.current.set(path, text)
          st = EditorState.create({ doc: text, extensions: extensionsRef.current })
        }
        v.setState(st)
        setCurrent(path)
        currentRef.current = path
        applyDiagnostics()
      }
      if (line) {
        const l = v.state.doc.line(Math.min(Math.max(1, line), v.state.doc.lines))
        v.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: 'center' }) })
      }
      v.focus()
    },
    [pid, saveNow, applyDiagnostics],
  )

  /* ----- Editor einrichten ----- */
  const extensionsRef = useRef<ReturnType<typeof buildExtensions>>([])
  function buildExtensions() {
    return [
      basicSetup,
      StreamLanguage.define(stex),
      Prec.high(syntaxHighlighting(TEX_COLORS)),
      EditorView.lineWrapping,
      lintGutter(),
      autocompletion({ override: [makeCompletion(() => papersRef.current.map((p) => ({ ...p, source: { ...p.source } })), labels)], activateOnTyping: true }),
      Prec.highest(
        keymap.of([
          { key: 'Mod-s', run: () => (compile(), true), preventDefault: true },
          { key: 'Mod-Enter', run: () => (compile(), true) },
          { key: 'Mod-j', run: () => (syncForward(), true), preventDefault: true },
        ]),
      ),
      EditorView.updateListener.of((u) => {
        if (!u.docChanged) return
        setSaved(false)
        clearTimeout(saveTimer.current)
        saveTimer.current = window.setTimeout(saveNow, 900) // Autospeichern
      }),
    ]
  }

  useEffect(() => {
    if (!files || !files.length || !editorEl.current || view.current) return
    extensionsRef.current = buildExtensions()
    const first = files.some((f) => f.path === 'main.tex') ? 'main.tex' : files.find((f) => f.text)?.path
    if (!first) return
    ;(async () => {
      const text = await latexApi.read(pid, first)
      texts.current.set(first, text)
      view.current = new EditorView({ parent: editorEl.current!, state: EditorState.create({ doc: text, extensions: extensionsRef.current }) })
      setCurrent(first)
      currentRef.current = first
      // alle .tex-Dateien im Hintergrund lesen (für \ref-Vorschläge)
      for (const f of files.filter((x) => x.path.endsWith('.tex') && x.path !== first)) texts.current.set(f.path, await latexApi.read(pid, f.path).catch(() => ''))
      compile() // beim Öffnen einmal kompilieren → Vorschau aktuell
    })()
    return () => {
      clearTimeout(saveTimer.current)
    }
  }, [files === null || !files.length]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(
    () => () => {
      // beim Verlassen ungespeicherte Änderungen sichern
      const v = view.current
      if (v && texts.current.get(currentRef.current) !== v.state.doc.toString()) latexApi.write(pid, currentRef.current, v.state.doc.toString())
      v?.destroy()
      view.current = null
    },
    [pid],
  )

  /** Text an der Cursorposition einfügen (Bibliothek, Ausschnitte). */
  const insert = useCallback((text: string) => {
    const v = view.current
    if (!v) return
    const sel = v.state.selection.main
    v.dispatch({ changes: { from: sel.from, to: sel.to, insert: text }, selection: { anchor: sel.from + text.length } })
    v.focus()
  }, [])

  /* ----- Ersteinrichtung ----- */
  if (files === null) return <p className="muted pad">Lade LaTeX-Projekt…</p>
  if (!files.length)
    return (
      <div className="latex-setup">
        <h2>LaTeX-Projekt für „{project.name}“</h2>
        <p className="muted">Schreibe dein Survey in LaTeX – mit Live-Vorschau, Zitaten aus deiner Bibliothek und Fehlern direkt an der Zeile.</p>
        <div className="import-choices">
          <button
            className="import-choice"
            onClick={async () => {
              await latexApi.init(pid, project.name)
              await refresh()
            }}
          >
            <Icon name="plus" size={22} />
            <b>Neues Projekt</b>
            <small>Vorlage mit Kapiteln, Zitierstil und automatischem Literaturverzeichnis</small>
          </button>
          <button
            className="import-choice"
            onClick={async () => {
              await latexApi.init(pid, project.name)
              await refresh()
              setImportOpen(true)
            }}
          >
            <Icon name="upload" size={22} />
            <b>Vorhandenen Text übernehmen</b>
            <small>Overleaf-ZIP, .tex, Word, Markdown oder eingefügter Text</small>
          </button>
        </div>
        {importOpen && <LatexImport pid={pid} papers={allPapers} project={project} onClose={() => setImportOpen(false)} onDone={async (open) => { await refresh(); if (open) openFile(open) }} />}
      </div>
    )

  const errors = result?.issues.filter((i) => i.level === 'error') ?? []
  const warnings = result?.issues.filter((i) => i.level === 'warning') ?? []

  const { show, toggle, sideW, split, full, setFull, startDrag, bodyRef } = layout
  const cols = [
    show.side && `${sideW}px`,
    show.side && (show.editor || show.pdf) && '6px',
    show.editor && `minmax(0, ${show.pdf ? split : 1}fr)`,
    show.editor && show.pdf && '6px',
    show.pdf && `minmax(0, ${show.editor ? 1 - split : 1}fr)`,
  ].filter(Boolean).join(' ')

  return (
    <div className={'latex' + (full ? ' full' : '')}>
      <div className="latex-bar">
        <div className="seg" role="group" aria-label="Bereiche">
          <button className={'seg-btn txt' + (show.side ? ' on' : '')} onClick={() => toggle('side')} title="Dateien & Bibliothek ein/aus (Alt+1)">
            <Icon name="folder" size={14} />
          </button>
          <button className={'seg-btn txt' + (show.editor ? ' on' : '')} onClick={() => toggle('editor')} title="Editor ein/aus (Alt+2)">
            <Icon name="edit" size={14} />
          </button>
          <button className={'seg-btn txt' + (show.pdf ? ' on' : '')} onClick={() => toggle('pdf')} title="PDF-Vorschau ein/aus (Alt+3)">
            <Icon name="book" size={14} />
          </button>
        </div>
        <button className={'btn ghost' + (full ? ' on' : '')} onClick={() => setFull(!full)} title="Vollbild – nur der Editor (Alt+F, Esc beendet)">
          ⛶
        </button>
        <span className={'save-state' + (saved ? '' : ' dirty')}>{saved ? 'Gespeichert' : 'Speichert…'}</span>
        <span className="muted latex-current">{current}</span>
        <span className="spacer" />
        <button className="btn ghost" onClick={() => setImportOpen(true)} title="Overleaf-ZIP, .tex, Word, Markdown oder Text übernehmen">
          <Icon name="upload" size={15} /> <span className="hide-sm">Text übernehmen</span>
        </button>
        <button className="btn ghost" onClick={syncForward} title="Stelle im PDF zeigen (⌘J)">
          → PDF
        </button>
        <a className="btn ghost" href={`${base(pid)}/pdf`} download={`${slug(project.name)}.pdf`} title="PDF herunterladen">
          <Icon name="download" size={15} />
        </a>
        <button className="btn primary" onClick={compile} disabled={compiling} title="Speichern & kompilieren (⌘S)">
          {compiling ? 'Kompiliert…' : 'Kompilieren'}
        </button>
      </div>

      <div className="latex-body" ref={bodyRef} style={{ gridTemplateColumns: cols }}>
        {show.side && (
          <aside className="latex-side">
            <Tabs className="side-tabs" tabs={[['files', 'Dateien', 'folder'], ['lib', 'Bibliothek', 'book']]} main={2} value={leftTab} onChange={setLeftTab} />
            {leftTab === 'files' ? (
              <FileTree pid={pid} files={files} current={current} onOpen={openFile} onChanged={refresh} />
            ) : (
              <LibraryPanel pid={pid} papers={papers} onInsert={insert} onChanged={refresh} />
            )}
          </aside>
        )}
        {show.side && (show.editor || show.pdf) && <div className="splitter" onMouseDown={startDrag('side')} title="Ziehen zum Ändern der Breite · Doppelklick: Standard" onDoubleClick={() => layout.reset()} />}

        {/* Editor bleibt immer eingehängt (Zustand, Verlauf), wird nur versteckt */}
        <div className="latex-editor" style={{ display: show.editor ? undefined : 'none' }}>
          <div ref={editorEl} className="cm-host" />
          {result && (
            <div className={'latex-issues' + (errors.length ? ' has-errors' : '')}>
              <div className="issues-head">
                <b>{errors.length ? `${errors.length} Fehler` : result.hasPdf ? '✓ Erfolgreich' : 'Kein PDF'}</b>
                {warnings.length > 0 && <span className="muted">{warnings.length === 1 ? '1 Warnung' : `${warnings.length} Warnungen`}</span>}
                <span className="muted">
                  {result.engine} · {(result.ms / 1000).toFixed(1)} s
                </span>
                <span className="spacer" />
                <button className="link" onClick={() => setShowLog(!showLog)}>
                  {showLog ? 'Log ausblenden' : 'Log'}
                </button>
              </div>
              <div className="issues-list">
                {[...errors, ...warnings].slice(0, 30).map((i, k) => (
                  <button key={k} className={'issue ' + i.level} onClick={() => i.line && openFile(i.file || 'main.tex', i.line)}>
                    <span>{i.level === 'error' ? '●' : '▲'}</span>
                    <span className="issue-loc">{i.file ? `${i.file}:${i.line}` : i.line ? `Zeile ${i.line}` : ''}</span>
                    <span>{explain(i.message)}</span>
                  </button>
                ))}
              </div>
              {showLog && <pre className="latex-log">{result.log}</pre>}
            </div>
          )}
        </div>
        {show.editor && show.pdf && <div className="splitter" onMouseDown={startDrag('split')} title="Ziehen zum Ändern der Aufteilung · Doppelklick: halbe-halbe" onDoubleClick={() => layout.reset()} />}

        {show.pdf && (
          <PdfPreview
            pid={pid}
            version={pdfVersion}
            highlight={highlight}
            onInverse={async (page, x, y) => {
              const r = await latexApi.inverse(pid, page, x, y).catch(() => null)
              if (r && files.some((f) => f.path === r.file)) {
                if (!show.editor) toggle('editor')
                openFile(r.file, r.line)
              }
            }}
            empty={engine === null ? 'Keine LaTeX-Engine gefunden – im Docker-Image ist Tectonic enthalten.' : compiling ? 'Kompiliert…' : 'Noch kein PDF – ⌘S zum Kompilieren'}
          />
        )}
      </div>

      {importOpen && (
        <LatexImport
          pid={pid}
          papers={allPapers}
          project={project}
          onClose={() => setImportOpen(false)}
          onDone={async (open) => {
            states.current.clear() // geänderte Dateien neu laden
            const v = view.current
            if (v) {
              const text = await latexApi.read(pid, currentRef.current).catch(() => null)
              if (text !== null) {
                texts.current.set(currentRef.current, text)
                v.setState(EditorState.create({ doc: text, extensions: extensionsRef.current }))
              }
            }
            await refresh()
            if (open) await openFile(open)
            compile()
          }}
        />
      )}
    </div>
  )
}

/** Häufige LaTeX-Fehler auf Deutsch erklären. */
function explain(msg: string) {
  const m = msg.replace(/\s+/g, ' ')
  if (/Undefined control sequence/i.test(m)) return `${m} – unbekannter Befehl (Tippfehler oder fehlendes Paket?)`
  if (/Missing \$ inserted/i.test(m)) return `${m} – Mathe-Zeichen (_ ^ …) außerhalb von $…$ – evtl. mit \\_ maskieren`
  if (/Citation .* undefined/i.test(m)) return `${m} – Zitierschlüssel nicht in der Bibliothek`
  if (/Reference .* undefined/i.test(m)) return `${m} – \\label fehlt oder einmal mehr kompilieren`
  if (/File .* not found/i.test(m)) return `${m} – Datei/Pfad prüfen`
  if (/Runaway argument|File ended while scanning/i.test(m)) return `${m} – vermutlich fehlt eine schließende }`
  if (/Extra alignment tab/i.test(m)) return `${m} – zu viele & in einer Tabellenzeile`
  return m
}

/* ---------------- Dateibaum ---------------- */

function FileTree({ pid, files, current, onOpen, onChanged }: { pid: string; files: FileEntry[]; current: string; onOpen: (p: string) => void; onChanged: () => void }) {
  const upload = useRef<HTMLInputElement>(null)
  const add = async () => {
    const name = prompt('Neue Datei (z.B. kapitel/03-methoden.tex):', tx('kapitel/neues-kapitel.tex', 'chapters/new-chapter.tex'))
    if (!name) return
    await latexApi.write(pid, name, name.endsWith('.tex') ? `\\section{${name.split('/').pop()!.replace(/\.tex$/, '').replace(/^\d+-/, '')}}\n\n` : '')
    await onChanged()
    if (name.endsWith('.tex')) onOpen(name)
  }
  return (
    <div className="file-tree">
      <div className="tree-actions">
        <button className="cite-btn" onClick={add}>
          + Datei
        </button>
        <button className="cite-btn" onClick={() => upload.current?.click()}>
          Hochladen
        </button>
        <input
          ref={upload}
          type="file"
          multiple
          hidden
          onChange={async (e) => {
            for (const f of e.target.files ?? []) {
              const dir = /\.(png|jpe?g|pdf|svg|gif)$/i.test(f.name) ? texDirs().figures + '/' : ''
              await latexApi.write(pid, dir + f.name, await f.arrayBuffer())
            }
            e.target.value = ''
            onChanged()
          }}
        />
      </div>
      {files.map((f) => (
        <div key={f.path} className={'tree-item' + (f.path === current ? ' on' : '') + (f.text ? '' : ' bin')}>
          <button className="tree-name" onClick={() => (f.text ? onOpen(f.path) : navigator.clipboard.writeText(f.path))} title={f.text ? 'Öffnen' : 'Pfad kopieren'}>
            <span className="tree-indent" style={{ width: (f.path.split('/').length - 1) * 12 }} />
            {f.path.split('/').pop()}
            {f.path === 'literatur.bib' && <small className="muted"> auto</small>}
          </button>
          {f.path !== 'main.tex' && f.path !== 'literatur.bib' && (
            <span className="tree-tools">
              <button
                className="icon-btn"
                title="Umbenennen"
                onClick={async () => {
                  const to = prompt('Neuer Pfad:', f.path)
                  if (to && to !== f.path) {
                    await latexApi.rename(pid, f.path, to)
                    onChanged()
                  }
                }}
              >
                <Icon name="edit" size={12} />
              </button>
              <button
                className="icon-btn"
                title="Löschen"
                onClick={async () => {
                  if (!confirm(`${f.path} löschen?`)) return
                  await latexApi.remove(pid, f.path)
                  onChanged()
                }}
              >
                <Icon name="trash" size={12} />
              </button>
            </span>
          )}
        </div>
      ))}
    </div>
  )
}

/* ---------------- Bibliothek im Editor ---------------- */

function LibraryPanel({ pid, papers, onInsert, onChanged }: { pid: string; papers: Paper[]; onInsert: (t: string) => void; onChanged: () => void }) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const graphics = (useGraphics(papers, pid) ?? []).filter((g) => g.svg && (!q || graphicTitle(g).toLowerCase().includes(q.toLowerCase())))
  const annos = useLiveQuery(() => (open ? db.annotations.where('paperId').equals(open).toArray() : Promise.resolve([] as Annotation[])), [open]) ?? []
  const ql = q.toLowerCase()
  const shown = papers.filter((p) => !ql || `${p.title} ${p.authors} ${citeKey(p)}`.toLowerCase().includes(ql))

  const quote = (a: Annotation, p: Paper) => `\\enquote{${texEscape((a.text ?? '').replace(/\s+/g, ' ').trim())}} \\citep[${tx('S.', 'p.')}~${a.page}]{${citeKey(p)}}`
  const figure = async (a: Annotation, p: Paper) => {
    if (!a.image) return
    const name = `${texDirs().figures}/${citeKey(p)}-s${a.page}-${a.id.slice(0, 4)}.png`
    const bin = Uint8Array.from(atob(a.image.split(',')[1]), (c) => c.charCodeAt(0))
    await latexApi.write(pid, name, bin)
    onChanged()
    onInsert(
      `\\begin{figure}[ht]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${name}}\n  \\caption{${texEscape(a.caption || tx('Abbildung', 'Figure'))} (${tx('aus', 'from')} \\citet{${citeKey(p)}}, ${tx('S.', 'p.')}~${a.page})}\n  \\label{fig:${citeKey(p)}-${a.page}}\n\\end{figure}\n`,
    )
  }

  return (
    <div className="lib-panel">
      <div className="sb-search">
        <Icon name="search" size={14} />
        <input placeholder="Paper suchen…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <small className="muted">Klick fügt an der Cursorposition ein – oder ins Dokument ziehen.</small>
      {graphics.length > 0 && (
        <div className="lib-paper">
          <div className="lib-head">
            <button className="lib-toggle" onClick={() => setOpen(open === 'graphics' ? null : 'graphics')}>
              {open === 'graphics' ? '▾' : '▸'} <b>Grafiken</b>
            </button>
          </div>
          {open === 'graphics' && (
            <div className="lib-annos">
              {graphics.map((g) => (
                <button
                  key={g.id}
                  className="lib-anno"
                  title="Als Abbildung einfügen"
                  onClick={async () => {
                    const r = await graphicToLatex(g.id, pid)
                    onChanged()
                    onInsert(r.code + '\n')
                  }}
                >
                  {graphicTitle(g)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {shown.map((p) => (
        <div key={p.id} className="lib-paper">
          <div className="lib-head">
            <button className="lib-toggle" onClick={() => setOpen(open === p.id ? null : p.id)}>
              {open === p.id ? '▾' : '▸'} <b>{p.title}</b>
            </button>
            <button
              className="cite-btn"
              draggable
              onDragStart={(e) => e.dataTransfer.setData('text/plain', `\\citep{${citeKey(p)}}`)}
              onClick={() => onInsert(`\\citep{${citeKey(p)}}`)}
              title={citeInline(p)}
            >
              \citep
            </button>
          </div>
          {open === p.id && (
            <div className="lib-annos">
              {!annos.filter((a) => a.type === 'highlight' || a.type === 'clip').length && <small className="muted">Keine Markierungen.</small>}
              {annos
                .filter((a) => (a.type === 'highlight' && a.text) || (a.type === 'clip' && a.image))
                .sort((a, b) => a.page - b.page)
                .map((a) => (
                  <button
                    key={a.id}
                    className="lib-anno"
                    style={{ borderLeftColor: colorOf(a.color).hex }}
                    draggable={a.type === 'highlight'}
                    onDragStart={(e) => e.dataTransfer.setData('text/plain', quote(a, p))}
                    onClick={() => (a.type === 'clip' ? figure(a, p) : onInsert(quote(a, p)))}
                    title={a.type === 'clip' ? 'Als Abbildung einfügen' : 'Als Zitat einfügen'}
                  >
                    {a.type === 'clip' ? (
                      <>
                        <img src={a.image} alt="" /> {a.caption || 'Ausschnitt'}
                      </>
                    ) : (
                      a.text
                    )}
                    <small>S. {a.page}</small>
                  </button>
                ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

/* ---------------- PDF-Vorschau mit SyncTeX ---------------- */

function PdfPreview({
  pid,
  version,
  highlight,
  onInverse,
  empty,
}: {
  pid: string
  version: number
  highlight: { page: number; x: number; y: number; w: number; h: number; at: number } | null
  onInverse: (page: number, x: number, y: number) => void
  empty: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [pages, setPages] = useState<{ w: number; h: number }[]>([])
  const [scale, setScale] = useState(1)
  const [missing, setMissing] = useState(false)
  const [boxW, setBoxW] = useState(0)

  // Breite beobachten (Trennlinie ziehen, Fenster ändern) → PDF passend neu rendern
  useEffect(() => {
    const el = box.current
    if (!el) return
    let t = 0
    const ro = new ResizeObserver(([e]) => {
      clearTimeout(t)
      t = window.setTimeout(() => setBoxW((w) => (Math.abs(w - e.contentRect.width) > 24 ? e.contentRect.width : w)), 250)
    })
    ro.observe(el)
    return () => {
      clearTimeout(t)
      ro.disconnect()
    }
  }, [])

  useEffect(() => {
    let dead = false
    ;(async () => {
      const r = await fetch(`${base(pid)}/pdf?v=${version}`)
      if (!r.ok) return setMissing(true)
      setMissing(false)
      const task = openPdf(await r.arrayBuffer())
      try {
        const doc = await task.promise
        const width = (box.current?.clientWidth ?? 600) - 32
        const first = (await doc.getPage(1)).getViewport({ scale: 1 })
        const s = width / first.width
        const canvases: HTMLCanvasElement[] = []
        const sizes: { w: number; h: number }[] = []
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        for (let i = 1; i <= doc.numPages; i++) {
          const page = await doc.getPage(i)
          const vp = page.getViewport({ scale: s })
          const c = document.createElement('canvas')
          c.width = Math.floor(vp.width * dpr)
          c.height = Math.floor(vp.height * dpr)
          c.style.width = vp.width + 'px'
          c.style.height = vp.height + 'px'
          await page.render({ canvas: c, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined }).promise
          canvases.push(c)
          sizes.push({ w: vp.width, h: vp.height })
        }
        if (dead || !box.current) return
        // erst nach dem Rendern austauschen → kein Flackern, Scrollposition bleibt
        const top = box.current.scrollTop
        box.current.querySelectorAll('.pv-page canvas').forEach((c) => c.remove())
        setScale(s)
        setPages(sizes)
        requestAnimationFrame(() => {
          box.current?.querySelectorAll('.pv-page').forEach((el, i) => canvases[i] && el.prepend(canvases[i]))
          if (box.current) box.current.scrollTop = top
        })
      } finally {
        task.destroy()
      }
    })()
    return () => {
      dead = true
    }
  }, [pid, version, boxW])

  useEffect(() => {
    if (!highlight || !box.current) return
    const el = box.current.querySelector<HTMLElement>(`[data-pv="${highlight.page}"]`)
    if (el) box.current.scrollTo({ top: el.offsetTop + highlight.y * scale - box.current.clientHeight / 3, behavior: 'smooth' })
  }, [highlight, scale])

  return (
    <div className="pdf-preview" ref={box}>
      {missing && !pages.length && <p className="muted pad">{empty}</p>}
      {pages.map((p, i) => (
        <div
          key={i}
          className="pv-page"
          data-pv={i + 1}
          style={{ width: p.w, height: p.h }}
          onDoubleClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            onInverse(i + 1, (e.clientX - r.left) / scale, (e.clientY - r.top) / scale)
          }}
          title="Doppelklick: Stelle im Quelltext öffnen"
        >
          {highlight && highlight.page === i + 1 && (
            <div key={highlight.at} className="pv-hl" style={{ left: highlight.x * scale - 4, top: highlight.y * scale - 3, width: highlight.w * scale + 8, height: highlight.h * scale + 6 }} />
          )}
        </div>
      ))}
    </div>
  )
}


/* ---------------- Layout: Bereiche ein-/ausblenden, Größe ziehen, Vollbild ---------------- */

type Pane = 'side' | 'editor' | 'pdf'
const LS = 'pw-latex-layout'
const DEFAULTS = { side: true, editor: true, pdf: true, sideW: 250, split: 0.5 }

function useLayout() {
  const saved = (() => {
    try {
      return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(LS) ?? '{}') }
    } catch {
      return DEFAULTS
    }
  })()
  const [show, setShow] = useState<Record<Pane, boolean>>(() => {
    // kleine Bildschirme: von Anfang an Platz sparen
    const w = window.innerWidth
    return { side: saved.side && w >= 1100, editor: saved.editor, pdf: saved.pdf && (w >= 820 || !saved.editor) }
  })
  const [sideW, setSideW] = useState<number>(saved.sideW)
  const [split, setSplit] = useState<number>(saved.split)
  const [full, setFull] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    localStorage.setItem(LS, JSON.stringify({ ...show, sideW, split }))
  }, [show, sideW, split])

  const toggle = useCallback((p: Pane) => {
    setShow((s) => {
      const next = { ...s, [p]: !s[p] }
      if (!next.editor && !next.pdf) next[p === 'editor' ? 'pdf' : 'editor'] = true // nie beides ausblenden
      // schmale Fenster: Editor und PDF abwechselnd statt nebeneinander
      if (window.innerWidth < 820 && next[p] && (p === 'editor' || p === 'pdf')) next[p === 'editor' ? 'pdf' : 'editor'] = false
      return next
    })
  }, [])

  const startDrag = (what: 'side' | 'split') => (e: React.MouseEvent) => {
    e.preventDefault()
    const box = bodyRef.current?.getBoundingClientRect()
    if (!box) return
    document.body.classList.add('dragging-split')
    const move = (ev: MouseEvent) => {
      if (what === 'side') setSideW(Math.min(480, Math.max(170, ev.clientX - box.left)))
      else {
        const left = box.left + (bodyRef.current!.querySelector('.latex-side') ? sideW + 6 : 0)
        const width = box.right - left
        setSplit(Math.min(0.85, Math.max(0.15, (ev.clientX - left) / width)))
      }
    }
    const up = () => {
      document.body.classList.remove('dragging-split')
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  }

  // Tastatur: Alt+1/2/3 Bereiche, Alt+F Vollbild, Esc beendet Vollbild
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey) {
        const map: Record<string, Pane> = { Digit1: 'side', Digit2: 'editor', Digit3: 'pdf' }
        if (map[e.code]) {
          e.preventDefault()
          toggle(map[e.code])
        }
        if (e.code === 'KeyF') {
          e.preventDefault()
          setFull((f) => !f)
        }
      }
      if (e.key === 'Escape') setFull(false)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [toggle])

  return { show, toggle, sideW, split, full, setFull, startDrag, bodyRef, reset: () => (setSideW(DEFAULTS.sideW), setSplit(DEFAULTS.split)) }
}
