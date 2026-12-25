import { useRef, useState } from 'react'
import { findDuplicate, matchPdf, parseAny, type ImportEntry } from './bibimport'
import { db, emptyBrief, emptySource, normalizePaper, uid, type Paper } from './db'
import Icon from './Icon'
import { importPdf } from './importer'

type Row = { e: ImportEntry; dup?: Paper; pdf?: File; take: boolean }

/**
 * Import aus Zotero / BibTeX / RIS / CSL-JSON.
 * Tipp für Zotero: Sammlung → „Exportieren…“ → Format BibTeX, Haken bei „Dateien exportieren“ →
 * den entstandenen Ordner hier auswählen. PDFs werden automatisch zugeordnet.
 */
export default function ImportDialog({ projectId, onClose, flash }: { projectId: string | null; onClose: () => void; flash: (m: string) => void }) {
  const [rows, setRows] = useState<Row[] | null>(null)
  const [busy, setBusy] = useState('')
  const [mergeMeta, setMergeMeta] = useState(true)
  const fileInput = useRef<HTMLInputElement>(null)
  const dirInput = useRef<HTMLInputElement>(null)

  const load = async (list: FileList | null) => {
    if (!list?.length) return
    const files = [...list]
    const pdfs = files.filter((f) => /\.pdf$/i.test(f.name))
    const metas = files.filter((f) => /\.(bib|ris|json)$/i.test(f.name))
    const entries: ImportEntry[] = []
    for (const f of metas) {
      try {
        entries.push(...parseAny(f.name, await f.text()))
      } catch (err) {
        flash(`${f.name}: konnte nicht gelesen werden (${err instanceof Error ? err.message : err})`)
      }
    }
    const lib = (await db.papers.toArray()).map(normalizePaper)
    const used = new Set<File>()
    const rs: Row[] = entries.map((e) => {
      const pdf = matchPdf(e, pdfs)
      if (pdf) used.add(pdf)
      const dup = findDuplicate(e, lib)
      return { e, dup, pdf, take: !dup || (!!pdf && !dup) }
    })
    // PDFs ohne Literatureintrag ebenfalls anbieten
    for (const f of pdfs.filter((x) => !used.has(x)))
      rs.push({ e: { title: f.name.replace(/\.pdf$/i, ''), authors: '', year: '', source: {}, tags: [], files: [] }, pdf: f, take: true })
    if (!rs.length) flash('Keine Einträge gefunden. Unterstützt: .bib, .ris, .json (CSL) und PDFs.')
    setRows(rs)
  }

  const run = async () => {
    if (!rows) return
    let created = 0
    let updated = 0
    const todo = rows.filter((r) => r.take)
    for (let i = 0; i < todo.length; i++) {
      const { e, dup, pdf } = todo[i]
      setBusy(`Importiere ${i + 1}/${todo.length}: ${e.title.slice(0, 60)}`)
      const meta: Partial<Paper> = {
        title: e.title,
        authors: e.authors,
        year: e.year,
        tags: e.tags,
        source: { ...emptySource(), ...Object.fromEntries(Object.entries(e.source).filter(([, v]) => v)) },
      }
      try {
        if (dup) {
          // vorhandenes Paper: fehlende Angaben ergänzen, ggf. PDF nachreichen
          if (mergeMeta) {
            const ch: Partial<Paper> = {}
            if (!dup.authors && e.authors) ch.authors = e.authors
            if (!dup.year && e.year) ch.year = e.year
            ch.source = { ...dup.source, ...Object.fromEntries(Object.entries(e.source).filter(([k, v]) => v && !dup.source[k as keyof typeof dup.source])) }
            await db.papers.update(dup.id, ch)
          }
          if (pdf && !(await db.files.info(dup.id))) await db.files.put({ id: dup.id, data: await pdf.arrayBuffer() })
          updated++
        } else if (pdf) {
          const isPlainPdf = !e.authors && !e.year && !Object.keys(e.source).length
          await importPdf(await pdf.arrayBuffer(), pdf.name, projectId, isPlainPdf ? {} : meta)
          created++
        } else {
          // Literatureintrag ohne PDF – PDF kann später im Reader nachgereicht werden
          const now = Date.now()
          await db.papers.put({
            id: uid(),
            projectId,
            fileName: '',
            addedAt: now,
            openedAt: now,
            pageCount: 0,
            lastPage: 1,
            zoom: 0,
            status: 'neu',
            brief: emptyBrief(),
            indexed: true,
            detectedId: '',
            title: e.title,
            authors: e.authors,
            year: e.year,
            tags: e.tags,
            source: meta.source!,
          })
          created++
        }
      } catch (err) {
        flash(`Fehler bei „${e.title.slice(0, 40)}“: ${err instanceof Error ? err.message : err}`)
      }
    }
    setBusy('')
    flash(`Import fertig: ${created} neu, ${updated} ergänzt`)
    onClose()
  }

  return (
    <div className="modal-back" onClick={() => !busy && onClose()}>
      <div className="modal import-modal" onClick={(e) => e.stopPropagation()}>
        <h2>Literatur importieren</h2>
        {!rows ? (
          <>
            <p className="muted">Zotero, Citavi, Mendeley, JabRef, Google Scholar … – als BibTeX, RIS oder CSL-JSON, gerne zusammen mit den PDFs.</p>
            <div className="import-choices">
              <button className="import-choice" onClick={() => fileInput.current?.click()}>
                <Icon name="upload" size={22} />
                <b>Dateien wählen</b>
                <small>.bib / .ris / .json und PDFs (Mehrfachauswahl)</small>
              </button>
              <button className="import-choice" onClick={() => dirInput.current?.click()}>
                <Icon name="folder" size={22} />
                <b>Zotero-Exportordner</b>
                <small>Export mit „Dateien exportieren“ – PDFs werden automatisch zugeordnet</small>
              </button>
            </div>
            <input ref={fileInput} type="file" multiple hidden accept=".bib,.ris,.json,.pdf,application/pdf" onChange={(e) => load(e.target.files)} />
            <input
              ref={dirInput}
              type="file"
              hidden
              webkitdirectory=""
              onChange={(e) => load(e.target.files)}
            />
          </>
        ) : (
          <>
            <p>
              <b>{rows.length}</b> Einträge · {rows.filter((r) => r.pdf).length} mit PDF · {rows.filter((r) => r.dup).length} schon vorhanden
            </p>
            <div className="import-list">
              {rows.map((r, i) => (
                <label key={i} className="import-row">
                  <input type="checkbox" checked={r.take} onChange={(ev) => setRows(rows.map((x, j) => (j === i ? { ...x, take: ev.target.checked } : x)))} />
                  <span className="import-title">
                    {r.e.title}
                    <small className="muted">
                      {[r.e.authors.split(';')[0], r.e.year].filter(Boolean).join(' · ')}
                      {r.e.authors.includes(';') && ' et al.'}
                    </small>
                  </span>
                  <span className={'import-badge' + (r.pdf ? ' ok' : '')}>{r.pdf ? 'PDF ✓' : 'ohne PDF'}</span>
                  {r.dup && <span className="import-badge dup">vorhanden</span>}
                </label>
              ))}
            </div>
            <label className="import-opt">
              <input type="checkbox" checked={mergeMeta} onChange={(e) => setMergeMeta(e.target.checked)} /> Bei vorhandenen Papers fehlende Angaben (DOI, Jahr, Venue …) ergänzen
            </label>
            <div className="flash-btns">
              <button className="btn" disabled={!!busy} onClick={() => setRows(null)}>
                Zurück
              </button>
              <button className="btn primary" disabled={!!busy || !rows.some((r) => r.take)} onClick={run}>
                {busy || `${rows.filter((r) => r.take).length} importieren`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
