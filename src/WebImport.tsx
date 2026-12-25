import { useEffect, useRef, useState } from 'react'
import { go } from './App'
import { db } from './db'
import Icon from './Icon'
import { useLiveQuery } from './live'
import { importFromWeb } from './remote'

/** Ziel des Lesezeichens: #/import?url=…&doi=…&title=…&page=… */
export function WebImportPage() {
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '')
  const url = params.get('url') ?? ''
  const doi = params.get('doi') ?? ''
  const title = params.get('title') ?? ''
  const page = params.get('page') ?? ''
  const projects = useLiveQuery(() => db.projects.orderBy('createdAt').toArray(), [])
  const [projectId, setProjectId] = useState(() => localStorage.getItem('pw-import-project') ?? '')
  const [state, setState] = useState<{ kind: 'idle' | 'busy' | 'done' | 'err'; msg?: string; paperId?: string }>({ kind: 'idle' })

  const run = async () => {
    localStorage.setItem('pw-import-project', projectId)
    setState({ kind: 'busy', msg: 'Lade PDF und Literaturangaben…' })
    try {
      const r = await importFromWeb({ url: url || page, doi, title }, projectId || null)
      const fresh = (await db.papers.get(r.paper.id)) ?? r.paper // nach dem automatischen Metadaten-Abruf
      setState({ kind: 'done', paperId: fresh.id, msg: r.withPdf ? `„${fresh.title}“ importiert.` : `„${fresh.title}“ angelegt – kein frei verfügbares PDF gefunden, Literaturangaben sind gespeichert.` })
    } catch (e) {
      setState({ kind: 'err', msg: e instanceof Error ? e.message : String(e) })
    }
  }

  return (
    <div className="webimport">
      <div className="modal">
        <h2>Paper importieren</h2>
        <p className="wi-title">{title || url || page}</p>
        {page && <small className="muted wi-url">{page}</small>}
        {doi && <small className="muted">DOI: {doi}</small>}
        <label className="wi-project">
          In Projekt
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} disabled={state.kind !== 'idle'}>
            <option value="">— kein Projekt —</option>
            {projects?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {state.msg && <p className={state.kind === 'err' ? 'warn-text' : 'ok-text'}>{state.msg}</p>}
        <div className="flash-btns">
          {state.kind === 'done' ? (
            <>
              <button className="btn" onClick={() => window.close()}>
                Fenster schließen
              </button>
              <button className="btn primary" onClick={() => go('/paper/' + state.paperId)}>
                Jetzt lesen
              </button>
            </>
          ) : (
            <>
              <button className="btn" onClick={() => go('/')}>
                Abbrechen
              </button>
              <button className="btn primary" disabled={state.kind === 'busy' || !(url || page || doi)} onClick={run} autoFocus>
                {state.kind === 'busy' ? 'Importiere…' : 'Importieren'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** Lesezeichen-Code: erkennt PDF-Links, DOI und Titel auf arXiv, ACL, OpenReview, Verlagsseiten (citation_*-Metadaten). */
export function bookmarkletCode(origin: string) {
  const js = `(()=>{const m=n=>document.querySelector('meta[name="'+n+'"]')?.content||'';const u=location.href;let pdf=m('citation_pdf_url');if(/\\.pdf($|[?#])/i.test(u)||document.contentType==='application/pdf')pdf=u;window.open('${origin}/#/import?'+new URLSearchParams({url:pdf,page:u,doi:m('citation_doi')||m('dc.identifier').replace(/^doi:/i,''),title:m('citation_title')||document.title}),'_blank')})()`
  return 'javascript:' + encodeURIComponent(js)
}

/** Einrichtung: Lesezeichen in die Lesezeichenleiste ziehen + Eingangsordner erklären. */
export function WebImportSetup({ onClose }: { onClose: () => void }) {
  const link = useRef<HTMLAnchorElement>(null)
  const [inbox, setInbox] = useState('')
  useEffect(() => {
    // React blockiert javascript:-Links im JSX → Attribut direkt setzen
    link.current?.setAttribute('href', bookmarkletCode(location.origin))
    fetch('/api/inbox')
      .then((r) => r.json())
      .then((d) => setInbox(d.dir))
  }, [])
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal import-modal" onClick={(e) => e.stopPropagation()}>
        <h2>Ein-Klick-Import</h2>
        <h3>1. Aus dem Browser</h3>
        <p>
          Ziehe diesen Knopf in deine Lesezeichenleiste (⌘⇧B blendet sie ein):{' '}
          <a ref={link} className="bookmarklet" onClick={(e) => e.preventDefault()} title="In die Lesezeichenleiste ziehen">
            <Icon name="plus" size={14} /> In Paper Worker
          </a>
        </p>
        <p className="muted">
          Dann auf einer Paper-Seite (arXiv, ACL Anthology, OpenReview, Springer, ACM, IEEE, ScienceDirect …) oder einem geöffneten PDF auf das
          Lesezeichen klicken. Das Paper landet mit PDF, Titel, Autor:innen und lesbarem Dateinamen in deiner Bibliothek. Ist der Volltext hinter einer
          Bezahlschranke, sucht Paper Worker automatisch eine frei verfügbare Version.
        </p>
        <h3>2. Eingangsordner</h3>
        <p>
          Lege PDFs in den Ordner <code>{inbox}</code> – sie werden automatisch importiert. Unterordner werden zu Projekten:
          <br />
          <code>inbox/Survey Privacy/paper.pdf</code> → Projekt „Survey Privacy“.
        </p>
        <p className="muted">
          Mit Docker: In <code>docker-compose.yml</code> ist <code>./inbox</code> eingebunden – z.B. als Download-Ziel des Browsers verwenden. Importierte Dateien
          wandern nach <code>_importiert/</code>.
        </p>
        <div className="flash-btns">
          <button className="btn primary" onClick={onClose}>
            Fertig
          </button>
        </div>
      </div>
    </div>
  )
}
