import { tl } from './dictionary'
import { useLiveQuery } from './live'
import { useMemo, useRef, useState } from 'react'
import { go } from './App'
import { citeInline } from './cite'
import { LINK_TYPES, db, linkType, uid, type LinkType, type Paper, type Project } from './db'
import PaperLinks from './Links'

const NW = 200 // Knotenbreite
const NH = 66 // Knotenhöhe
const COL = 330 // Spaltenbreite pro Jahr
const ROW = 96

type Pos = Record<string, { x: number; y: number }>

/** Standard-Layout: Spalten nach Erscheinungsjahr – so wird die Entwicklung der Forschung sichtbar. */
function autoLayout(papers: Paper[]): Pos {
  const years = [...new Set(papers.map((p) => p.year || '?'))].sort((a, b) => (a === '?' ? 1 : b === '?' ? -1 : a.localeCompare(b)))
  const pos: Pos = {}
  years.forEach((y, ci) => {
    papers
      .filter((p) => (p.year || '?') === y)
      .sort((a, b) => a.title.localeCompare(b.title))
      .forEach((p, ri) => (pos[p.id] = { x: 30 + ci * COL, y: 50 + ri * ROW }))
  })
  return pos
}

export default function MapView({ project, papers }: { project: Project; papers: Paper[] }) {
  const ids = useMemo(() => new Set(papers.map((p) => p.id)), [papers])
  const links = useLiveQuery(() => db.links.toArray(), []) ?? []
  const visibleLinks = links.filter((l) => ids.has(l.from) && ids.has(l.to))
  const [hidden, setHidden] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<string | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; moved: boolean } | null>(null)
  const [live, setLive] = useState<Pos>({})
  const [linking, setLinking] = useState<{ from: string; x: number; y: number } | null>(null)
  const [pending, setPending] = useState<{ from: string; to: string } | null>(null)
  const box = useRef<HTMLDivElement>(null)

  const auto = useMemo(() => autoLayout(papers), [papers])
  const pos: Pos = { ...auto, ...(project.mapLayout ?? {}), ...live }
  const byId = new Map(papers.map((p) => [p.id, p]))

  const width = Math.max(800, ...Object.values(pos).map((p) => p.x + NW + 40))
  const height = Math.max(420, ...Object.values(pos).map((p) => p.y + NH + 40))

  const local = (e: React.MouseEvent) => {
    const r = box.current!.getBoundingClientRect()
    return { x: e.clientX - r.left + box.current!.scrollLeft, y: e.clientY - r.top + box.current!.scrollTop }
  }

  const persist = (id: string, p: { x: number; y: number }) =>
    db.projects.update(project.id, { mapLayout: { ...(project.mapLayout ?? {}), [id]: p } })

  const neighbors = useMemo(() => {
    if (!hover) return null
    const s = new Set([hover])
    for (const l of visibleLinks) {
      if (l.from === hover) s.add(l.to)
      if (l.to === hover) s.add(l.from)
    }
    return s
  }, [hover, visibleLinks])

  const yearsShown = [...new Set(papers.map((p) => p.year || '?'))]

  if (!papers.length) return <p className="muted pad">Noch keine Papers in diesem Projekt.</p>

  return (
    <div className="map-view">
      <div className="map-toolbar">
        <div className="legend">
          {LINK_TYPES.map((t) => {
            const n = visibleLinks.filter((l) => l.type === t.key).length
            return (
              <button
                key={t.key}
                className={'legend-item' + (hidden.has(t.key) ? ' off' : '')}
                onClick={() => {
                  const s = new Set(hidden)
                  if (s.has(t.key)) s.delete(t.key)
                  else s.add(t.key)
                  setHidden(s)
                }}
                title="Ein-/ausblenden"
              >
                <i style={{ background: t.color }} /> {t.label} <b>{n}</b>
              </button>
            )
          })}
        </div>
        <span className="spacer" />
        <button
          className="btn ghost"
          onClick={() => confirm('Alle Positionen zurücksetzen (Anordnung nach Jahr)?') && db.projects.update(project.id, { mapLayout: {} })}
        >
          Nach Jahr anordnen
        </button>
      </div>
      <p className="muted map-hint">
        Karten ziehen zum Anordnen · am <b>●</b> rechts ziehen und auf ein anderes Paper loslassen, um einen Bezug anzulegen ·
        Klick zeigt Details.
      </p>

      <div className="map-body">
        <div
          ref={box}
          className="map-canvas"
          onMouseMove={(e) => {
            if (drag) {
              const p = local(e)
              setLive({ [drag.id]: { x: Math.max(0, p.x - drag.dx), y: Math.max(0, p.y - drag.dy) } })
              if (!drag.moved) setDrag({ ...drag, moved: true })
            } else if (linking) {
              const p = local(e)
              setLinking({ ...linking, x: p.x, y: p.y })
            }
          }}
          onMouseUp={(e) => {
            if (drag) {
              if (drag.moved && live[drag.id]) persist(drag.id, live[drag.id])
              else setSelected(drag.id)
              setDrag(null)
              setTimeout(() => setLive({}), 50)
            }
            if (linking) {
              const target = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-node]')
              const to = target?.dataset.node
              if (to && to !== linking.from) setPending({ from: linking.from, to })
              setLinking(null)
            }
          }}
          onMouseLeave={() => {
            setDrag(null)
            setLinking(null)
            setLive({})
          }}
        >
          <div className="map-inner" style={{ width, height }}>
            {!project.mapLayout || !Object.keys(project.mapLayout).length
              ? yearsShown
                  .sort((a, b) => (a === '?' ? 1 : b === '?' ? -1 : a.localeCompare(b)))
                  .map((y, i) => (
                    <div key={y} className="year-label" style={{ left: 30 + i * COL, width: NW }}>
                      {y === '?' ? 'ohne Jahr' : y}
                    </div>
                  ))
              : null}

            <svg className="map-edges" width={width} height={height}>
              <defs>
                {LINK_TYPES.map((t) => (
                  <marker key={t.key} id={'arr-' + t.key} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
                    <path d="M0,0 L10,5 L0,10 z" fill={t.color} />
                  </marker>
                ))}
              </defs>
              {visibleLinks
                .filter((l) => !hidden.has(l.type))
                .map((l) => {
                  const a = pos[l.from]
                  const b = pos[l.to]
                  if (!a || !b) return null
                  const t = linkType(l.type)
                  const { d, mx, my } = edgePath(a, b)
                  const dim = neighbors && !(neighbors.has(l.from) && neighbors.has(l.to))
                  return (
                    <g key={l.id} opacity={dim ? 0.12 : 1}>
                      <path d={d} stroke={t.color} strokeWidth={2} fill="none" markerEnd={`url(#arr-${t.key})`} />
                      <text x={mx} y={my - 5} className="edge-label" fill={t.color}>
                        {t.label}
                      </text>
                      <title>{`${byId.get(l.from)?.title} ${tl(t.label)} ${byId.get(l.to)?.title}${l.note ? '\n' + l.note : ''}`}</title>
                    </g>
                  )
                })}
              {linking && pos[linking.from] && (
                <line
                  x1={pos[linking.from].x + NW}
                  y1={pos[linking.from].y + NH / 2}
                  x2={linking.x}
                  y2={linking.y}
                  stroke="var(--ink)"
                  strokeDasharray="5 4"
                  strokeWidth={1.5}
                />
              )}
            </svg>

            {papers.map((p) => {
              const q = pos[p.id]
              const dim = neighbors && !neighbors.has(p.id)
              const degree = visibleLinks.filter((l) => l.from === p.id || l.to === p.id).length
              return (
                <div
                  key={p.id}
                  data-node={p.id}
                  className={'map-node status-' + p.status + (selected === p.id ? ' sel' : '') + (dim ? ' dim' : '')}
                  style={{ left: q.x, top: q.y, width: NW, height: NH }}
                  onMouseEnter={() => setHover(p.id)}
                  onMouseLeave={() => setHover(null)}
                  onMouseDown={(e) => {
                    if ((e.target as HTMLElement).closest('.node-handle')) return
                    e.preventDefault()
                    const m = local(e)
                    setDrag({ id: p.id, dx: m.x - q.x, dy: m.y - q.y, moved: false })
                  }}
                  onDoubleClick={() => go('/paper/' + p.id)}
                  title="Doppelklick öffnet das Paper"
                >
                  <div className="node-title">{p.title}</div>
                  <div className="node-meta">
                    {citeInline(p).slice(1, -1)}
                    {degree > 0 && <span className="node-deg">{degree}</span>}
                  </div>
                  <span
                    className="node-handle"
                    title="Ziehen, um einen Bezug anzulegen"
                    onMouseDown={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      const m = local(e)
                      setLinking({ from: p.id, x: m.x, y: m.y })
                    }}
                  />
                </div>
              )
            })}
          </div>
        </div>

        {selected && byId.get(selected) && (
          <aside className="map-panel">
            <div className="map-panel-head">
              <div>
                <h3>{byId.get(selected)!.title}</h3>
                <small className="muted">{citeInline(byId.get(selected)!)}</small>
              </div>
              <button className="icon-btn" onClick={() => setSelected(null)} title="Schließen">
                ✕
              </button>
            </div>
            <button className="btn full" onClick={() => go('/paper/' + selected)}>
              Paper öffnen
            </button>
            <PaperLinks paper={byId.get(selected)!} candidates={papers} onOpen={(id) => setSelected(id)} />
          </aside>
        )}
      </div>

      <LinkTextList papers={papers} links={visibleLinks} />

      {pending && (
        <div className="modal-back" onClick={() => setPending(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Bezug anlegen</h2>
            <p>
              <b>{byId.get(pending.from)?.title}</b>
            </p>
            <div className="type-grid">
              {LINK_TYPES.map((t) => (
                <button
                  key={t.key}
                  className="type-btn"
                  style={{ borderColor: t.color, color: t.color }}
                  onClick={async () => {
                    const exists = links.some((l) => l.from === pending.from && l.to === pending.to && l.type === t.key)
                    if (!exists)
                      await db.links.add({
                        id: uid(),
                        from: pending.from,
                        to: pending.to,
                        type: t.key as LinkType,
                        note: '',
                        evidenceId: null,
                        createdAt: Date.now(),
                      })
                    setSelected(pending.from)
                    setPending(null)
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <p>
              <b>{byId.get(pending.to)?.title}</b>
            </p>
            <small className="muted">Begründung und Beleg kannst du danach im Panel rechts ergänzen.</small>
          </div>
        </div>
      )}
    </div>
  )
}

/** Kante vom rechten Rand der Quelle zum linken Rand des Ziels (oder umgekehrt), als sanfte Kurve. */
function edgePath(a: { x: number; y: number }, b: { x: number; y: number }) {
  const forward = b.x >= a.x + NW / 2
  const x1 = forward ? a.x + NW : a.x
  const x2 = forward ? b.x : b.x + NW
  const y1 = a.y + NH / 2
  const y2 = b.y + NH / 2
  const sameCol = Math.abs(a.x - b.x) < NW / 2
  if (sameCol) {
    // gleiche Spalte: Bogen rechts herum
    const sx = a.x + NW
    const bend = 60 + Math.abs(y2 - y1) * 0.15
    return { d: `M${sx},${y1} C${sx + bend},${y1} ${sx + bend},${y2} ${sx},${y2}`, mx: sx + bend * 0.75, my: (y1 + y2) / 2 }
  }
  const c = Math.max(40, Math.abs(x2 - x1) / 2)
  const d = `M${x1},${y1} C${x1 + (forward ? c : -c)},${y1} ${x2 - (forward ? c : -c)},${y2} ${x2},${y2}`
  return { d, mx: (x1 + x2) / 2, my: (y1 + y2) / 2 }
}

/** Dieselben Bezüge als Text – direkt als Gliederungshilfe fürs Survey nutzbar. */
function LinkTextList({ papers, links }: { papers: Paper[]; links: { from: string; to: string; type: string; note: string }[] }) {
  const byId = new Map(papers.map((p) => [p.id, p]))
  if (!links.length) return null
  return (
    <section className="link-text">
      <h3>Bezüge als Text</h3>
      {LINK_TYPES.map((t) => {
        const ls = links.filter((l) => l.type === t.key)
        if (!ls.length) return null
        return (
          <div key={t.key} className="lt-group">
            <h4 style={{ color: t.color }}>{t.label}</h4>
            <ul>
              {ls.map((l, i) => {
                const a = byId.get(l.from)
                const b = byId.get(l.to)
                if (!a || !b) return null
                return (
                  <li key={i}>
                    <b>{a.title}</b> {citeInline(a)} {t.label} <b>{b.title}</b> {citeInline(b)}
                    {l.note && <span className="muted"> – {l.note}</span>}
                  </li>
                )
              })}
            </ul>
          </div>
        )
      })}
    </section>
  )
}
