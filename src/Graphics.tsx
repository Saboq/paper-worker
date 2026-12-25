import { useEffect, useRef, useState } from 'react'
import { copyText } from './cite'
import { db, uid, type Paper, type Project } from './db'
import { download, safeName } from './export'
import { currentLang } from './i18n'
import Icon from './Icon'
import { t } from './lang'
import { useLiveQuery } from './live'
import Menu from './Menu'
import type { Diagram } from './model'
import { AutoText } from './Sidebar'

/** draw.io (diagrams.net) im Einbettungsmodus – die Diagrammdaten bleiben im Browser, gespeichert wird lokal. */
const DRAWIO = 'https://embed.diagrams.net'

const BLANK = '<mxfile><diagram name="Paper"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>'
const svgSrc = (svg: string) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
export const graphicTitle = (g: Diagram) => g.title || t('Methodik', 'Method')

/** Grafiken eines Projekts (mit denen seiner Papers) oder eines einzelnen Papers. */
export const useGraphics = (papers: Paper[], projectId?: string) => {
  const ids = new Set(papers.map((p) => p.id))
  return useLiveQuery(() => db.diagrams.toArray(), [])
    ?.filter((g) => (projectId && g.projectId === projectId) || (g.paperId && ids.has(g.paperId)))
    .sort((a, b) => (b.createdAt ?? b.updatedAt) - (a.createdAt ?? a.updatedAt))
}

/** Grafik als Datei ins LaTeX-Projekt legen; zurück kommt der passende Abbildungscode. */
export async function graphicToLatex(id: string, projectId: string) {
  const r = await fetch(`/api/graphics/${encodeURIComponent(id)}/latex`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId }) })
  const d = (await r.json()) as { path: string; code: string; error?: string }
  if (!r.ok) throw new Error(d.error)
  return d
}

export default function Graphics({ papers, project, paper }: { papers: Paper[]; project?: Project; paper?: Paper }) {
  const list = useGraphics(papers, project?.id)
  const [openId, setOpenId] = useState<string | null>(null)
  const [editId, setEditId] = useState<string | null>(null)
  const byId = new Map(papers.map((p) => [p.id, p]))
  const current = list?.find((g) => g.id === openId)
  const editing = list?.find((g) => g.id === editId)
  if (!list) return null

  const create = async () => {
    const now = Date.now()
    const id = uid()
    await db.diagrams.put({ id, paperId: paper?.id ?? null, projectId: paper ? null : (project?.id ?? null), title: t('Neue Grafik', 'New graphic'), caption: '', xml: BLANK, svg: '', createdAt: now, updatedAt: now })
    setEditId(id)
  }

  return (
    <div className="graphics">
      <div className="graphics-head">
        <p className="muted">Abläufe, Bäume, Zeitstrahlen, Diagramme und Tabellen. Ein verbundener Agent zeichnet sie auf Zuruf, du kannst sie weiterbearbeiten.</p>
        <button className="btn" onClick={create}>
          <Icon name="plus" size={15} /> Neue Grafik
        </button>
      </div>
      {!list.length && (
        <div className="graphics-empty">
          <b>Noch keine Grafik</b>
          <p className="muted">{paper ? 'Bitte zum Beispiel Claude: „Zeichne das Vorgehen dieses Papers als Ablauf.“' : 'Bitte zum Beispiel Claude: „Zeichne einen Zeitstrahl der Papers in diesem Projekt.“'}</p>
        </div>
      )}
      <div className="graphics-grid">
        {list.map((g) => (
          <button key={g.id} className="graphic-card" onClick={() => setOpenId(g.id)}>
            <span className="graphic-pic">{g.svg ? <img src={svgSrc(g.svg)} alt="" /> : <span>Noch leer</span>}</span>
            <b>{graphicTitle(g)}</b>
            {!paper && g.paperId && <small>{byId.get(g.paperId)?.title}</small>}
          </button>
        ))}
      </div>
      {current && !editing && (
        <GraphicView
          g={current}
          projectId={project?.id ?? current.projectId ?? (current.paperId ? byId.get(current.paperId)?.projectId : null) ?? null}
          onEdit={() => setEditId(current.id)}
          onClose={() => setOpenId(null)}
        />
      )}
      {editing && (
        <DrawioEditor
          title={graphicTitle(editing)}
          xml={editing.xml || BLANK}
          // Ab hier gilt die Fassung aus draw.io; die Beschreibung, aus der die Grafik entstand, passt nicht mehr
          onSave={(xml, svg) => db.diagrams.update(editing.id, { spec: null, xml, ...(svg ? { svg } : {}), updatedAt: Date.now() })}
          onClose={() => setEditId(null)}
        />
      )}
    </div>
  )
}

function GraphicView({ g, projectId, onEdit, onClose }: { g: Diagram; projectId: string | null; onEdit: () => void; onClose: () => void }) {
  const [title, setTitle] = useState(graphicTitle(g))
  const [caption, setCaption] = useState(g.caption ?? '')
  const [msg, setMsg] = useState('')
  const name = safeName(graphicTitle(g))
  const known = useRef({ title, caption })
  // Nur speichern, was hier geändert wurde – ein Agent kann dieselbe Grafik gerade umbenennen
  const save = () => {
    const next = { title: title.trim() || known.current.title, caption }
    if (next.title === known.current.title && next.caption === known.current.caption) return
    known.current = next
    db.diagrams.update(g.id, { ...next, updatedAt: Date.now() })
  }
  const close = () => (save(), onClose())
  return (
    <div className="modal-back" onClick={close}>
      <div className="modal graphic-view" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={graphicTitle(g)}>
        <div className="graphic-bar">
          <input className="title-input" value={title} onChange={(e) => setTitle(e.target.value)} onBlur={save} aria-label="Titel" />
          <Menu
            title="Weitere Aktionen"
            label={<Icon name="more" />}
            items={[
              { head: 'Herunterladen' },
              ...(g.svg
                ? [
                    { label: 'SVG', icon: 'download', act: () => download(`${name}.svg`, g.svg, 'image/svg+xml') },
                    { label: 'PNG', icon: 'download', act: async () => download(`${name}.png`, await (await fetch(`/api/graphics/${g.id}/png`)).blob(), 'image/png') },
                  ]
                : []),
              ...(g.xml ? [{ label: 'draw.io', icon: 'download', act: () => download(`${name}.drawio`, g.xml, 'application/vnd.jgraph.mxfile') }] : []),
              '-',
              {
                label: 'Grafik löschen',
                icon: 'trash',
                danger: true,
                act: () => {
                  if (!confirm(`Grafik „${graphicTitle(g)}“ löschen?`)) return
                  db.diagrams.delete(g.id)
                  onClose()
                },
              },
            ]}
          />
          <button className="icon-btn" onClick={close} title="Schließen">
            <Icon name="close" />
          </button>
        </div>
        <div className="graphic-stage">{g.svg ? <img src={svgSrc(g.svg)} alt={caption || graphicTitle(g)} /> : <p className="muted">Die Vorschau entsteht, sobald du in draw.io speicherst.</p>}</div>
        <AutoText value={caption} minRows={1} placeholder="Bildunterschrift" onChange={setCaption} />
        <div className="study-btns">
          {msg && <span className="muted">{msg}</span>}
          <span className="spacer" />
          {g.xml && (
            <button className="btn" onClick={() => (save(), onEdit())}>
              <Icon name="edit" size={15} /> In draw.io bearbeiten
            </button>
          )}
          {projectId && g.svg && (
            <button
              className="btn primary"
              onClick={async () => {
                save()
                try {
                  const r = await graphicToLatex(g.id, projectId)
                  await copyText(r.code, 'Abbildungscode kopiert')
                  setMsg(`Liegt im LaTeX-Projekt: ${r.path}`)
                } catch (e) {
                  setMsg(e instanceof Error ? e.message : String(e))
                }
              }}
            >
              Für LaTeX übernehmen
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function DrawioEditor({ title, xml, onSave, onClose }: { title: string; xml: string; onSave: (xml: string, svg: string) => void; onClose: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const lastXml = useRef(xml)
  const exitAfterExport = useRef(false)

  useEffect(() => {
    const post = (msg: object) => frame.current?.contentWindow?.postMessage(JSON.stringify(msg), DRAWIO)
    const onMsg = (e: MessageEvent) => {
      if (e.origin !== DRAWIO || typeof e.data !== 'string') return
      let m: { event: string; xml?: string; data?: string; exit?: boolean }
      try {
        m = JSON.parse(e.data)
      } catch {
        return
      }
      if (m.event === 'init') post({ action: 'load', xml, autosave: 1, title })
      else if (m.event === 'autosave' && m.xml) {
        lastXml.current = m.xml
        onSave(m.xml, '')
      } else if (m.event === 'save' && m.xml) {
        lastXml.current = m.xml
        exitAfterExport.current = !!m.exit
        post({ action: 'export', format: 'xmlsvg', border: 8, spinKey: 'saving' }) // SVG-Vorschau (mit eingebettetem Diagramm)
      } else if (m.event === 'export' && m.data) {
        const b64 = m.data.split(',')[1] ?? ''
        const svg = m.data.includes(';base64,') ? new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))) : decodeURIComponent(b64)
        // Grafiken stehen immer auf Weiß, auch wenn die App dunkel ist
        onSave(lastXml.current, svg.replaceAll('color-scheme: light dark', 'color-scheme: light'))
        post({ action: 'status', message: 'Gespeichert', modified: false })
        if (exitAfterExport.current) onClose()
      } else if (m.event === 'exit') onClose()
    }
    addEventListener('message', onMsg)
    return () => removeEventListener('message', onMsg)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const src = `${DRAWIO}/?embed=1&proto=json&spin=1&ui=${document.documentElement.dataset.theme === 'dark' ? 'dark' : 'kennedy'}&saveAndExit=1&noSaveBtn=0&libraries=1&lang=${currentLang()}`
  return (
    <div className="drawio-modal">
      <iframe ref={frame} src={src} title="draw.io" />
    </div>
  )
}
