import { useMemo } from 'react'
import { colorOf } from './colors'
import { db, type Annotation } from './db'
import { useLiveQuery } from './live'

/**
 * Textansicht: der extrahierte Text des Papers als ruhiger Fließtext (ideal für zweispaltige Paper,
 * lange Abende und größere Schrift). Vorhandene Markierungen werden farbig hervorgehoben.
 * Text auswählen → markieren/kommentieren wie im PDF; die Position im PDF wird beim nächsten
 * Anzeigen der Seite automatisch ermittelt.
 */
export default function TextView({
  paperId,
  annos,
  activeId,
  onActivate,
  fontSize,
}: {
  paperId: string
  annos: Annotation[]
  activeId: string | null
  onActivate: (id: string) => void
  fontSize: number
}) {
  const texts = useLiveQuery(() => db.texts.where('paperId').equals(paperId).toArray(), [paperId])
  const pages = useMemo(() => (texts ?? []).sort((a, b) => a.page - b.page), [texts])

  if (!texts) return <p className="muted pad">Lade Text…</p>
  if (!pages.length) return <p className="muted pad">Für dieses Paper ist noch kein Text indexiert.</p>

  return (
    <div className="textview" style={{ ['--tv-size' as string]: fontSize + 'px' }}>
      {pages.map((t) => (
        <section key={t.page} className="tv-page" data-tvpage={t.page}>
          <div className="tv-page-no">Seite {t.page}</div>
          {paragraphs(t.text).map((para, i) => (
            <p key={i}>{markUp(para, annos.filter((a) => a.page === t.page && a.type === 'highlight' && a.text), activeId, onActivate)}</p>
          ))}
        </section>
      ))}
    </div>
  )
}

/** Absätze heuristisch rekonstruieren: nach Satzende + Großbuchstabe bzw. Abschnittsnummern umbrechen. */
function paragraphs(text: string): string[] {
  const parts = text.split(/(?<=[.!?:])\s+(?=(?:\d+(?:\.\d+)*\.?\s+[A-ZÄÖÜ][a-zäöü]+|Abstract|Introduction|Conclusion|References|Acknowledg)\b)/)
  return parts.flatMap((p) => (p.length > 1400 ? p.match(/[^.!?]+(?:[.!?]+\s*|$)/g)?.reduce<string[]>((acc, s) => {
    if (!acc.length || acc[acc.length - 1].length > 700) acc.push(s)
    else acc[acc.length - 1] += s
    return acc
  }, []) ?? [p] : [p]))
}

const norm = (s: string) => s.toLowerCase().replace(/[-­]\s+/g, '').replace(/\s+/g, ' ')

/** Markierungen im Absatz finden und als <mark> darstellen. */
function markUp(para: string, hls: Annotation[], activeId: string | null, onActivate: (id: string) => void) {
  const low = para.toLowerCase()
  const ranges: { from: number; to: number; a: Annotation }[] = []
  for (const a of hls) {
    const needle = norm(a.text!).slice(0, 400)
    let i = low.indexOf(needle)
    if (i === -1) i = low.indexOf(needle.slice(0, 60)) // Anfang reicht zum Verorten
    if (i === -1) continue
    const len = low.indexOf(needle) === -1 ? Math.min(needle.length, para.length - i) : needle.length
    if (!ranges.some((r) => i < r.to && i + len > r.from)) ranges.push({ from: i, to: i + len, a })
  }
  if (!ranges.length) return para
  ranges.sort((x, y) => x.from - y.from)
  const out: React.ReactNode[] = []
  let pos = 0
  for (const r of ranges) {
    if (r.from > pos) out.push(para.slice(pos, r.from))
    out.push(
      <mark
        key={r.a.id}
        className={'tv-mark' + (r.a.id === activeId ? ' active' : '')}
        style={{ background: colorOf(r.a.color).hex + '99' }}
        data-comment={r.a.comment ? '1' : undefined}
        title={r.a.comment || colorOf(r.a.color).label}
        onClick={(e) => {
          e.stopPropagation()
          onActivate(r.a.id)
        }}
      >
        {para.slice(r.from, r.to)}
      </mark>,
    )
    pos = r.to
  }
  out.push(para.slice(pos))
  return out
}
