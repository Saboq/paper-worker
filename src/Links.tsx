import { useLiveQuery } from './live'
import { useState } from 'react'
import { citeInline } from './cite'
import { colorOf } from './colors'
import { LINK_TYPES, db, linkType, uid, type Annotation, type LinkType, type Paper, type PaperLink } from './db'
import Icon from './Icon'

const shortRef = (p?: Paper) => (p ? `${citeInline(p).slice(1, -1)}` : 'gelöschtes Paper')

/**
 * Bezüge eines Papers: ausgehende („dieses Paper widerspricht X“) und eingehende
 * („Y baut auf diesem Paper auf“) – mit Notiz und optionaler Markierung als Beleg.
 */
export default function PaperLinks({
  paper,
  candidates,
  onOpen,
  onEvidence,
}: {
  paper: Paper
  candidates: Paper[]
  onOpen?: (paperId: string) => void
  onEvidence?: (a: Annotation) => void
}) {
  const links = useLiveQuery(
    async () => [
      ...(await db.links.where('from').equals(paper.id).toArray()),
      ...(await db.links.where('to').equals(paper.id).toArray()),
    ],
    [paper.id],
  )
  const allPapers = useLiveQuery(() => db.papers.toArray(), [])
  const evidence = useLiveQuery(
    () => db.annotations.where('paperId').equals(paper.id).filter((a) => a.type === 'highlight').toArray(),
    [paper.id],
  )
  const byId = new Map((allPapers ?? []).map((p) => [p.id, p]))
  const annoById = new Map((evidence ?? []).map((a) => [a.id, a]))
  const out = (links ?? []).filter((l) => l.from === paper.id)
  const inc = (links ?? []).filter((l) => l.to === paper.id && l.from !== paper.id)

  return (
    <div className="links">
      <LinkForm paper={paper} candidates={candidates} evidence={evidence ?? []} existing={out} />
      <SimilarPapers paper={paper} candidates={candidates} existing={[...out, ...inc]} onOpen={onOpen} />

      {!out.length && !inc.length && (
        <p className="muted pad">
          Noch keine Bezüge. Lege fest, worauf dieses Paper aufbaut, wem es widerspricht oder was es bestätigt – daraus entsteht
          die Zitationskarte deines Projekts.
        </p>
      )}

      {out.length > 0 && <div className="sb-page">Dieses Paper …</div>}
      {out.map((l) => (
        <LinkRow
          key={l.id}
          link={l}
          label={linkType(l.type).label}
          other={byId.get(l.to)}
          evidence={l.evidenceId ? annoById.get(l.evidenceId) : undefined}
          onOpen={onOpen}
          onEvidence={onEvidence}
        />
      ))}
      {inc.length > 0 && <div className="sb-page">Andere Papers …</div>}
      {inc.map((l) => (
        <LinkRow key={l.id} link={l} label={linkType(l.type).inverse} other={byId.get(l.from)} incoming onOpen={onOpen} />
      ))}
    </div>
  )
}

function LinkRow({
  link,
  label,
  other,
  incoming,
  evidence,
  onOpen,
  onEvidence,
}: {
  link: PaperLink
  label: string
  other?: Paper
  incoming?: boolean
  evidence?: Annotation
  onOpen?: (id: string) => void
  onEvidence?: (a: Annotation) => void
}) {
  const t = linkType(link.type)
  const [note, setNote] = useState(link.note)
  return (
    <div className="link-row" style={{ borderLeftColor: t.color }}>
      <div className="link-head">
        <span className="link-type" style={{ color: t.color }}>
          {incoming ? `${shortRef(other)} – ${label} diesem` : label}
        </span>
        <button className="icon-btn" title="Bezug löschen" onClick={() => db.links.delete(link.id)}>
          <Icon name="trash" size={14} />
        </button>
      </div>
      {!incoming && (
        <button className="link link-target" onClick={() => other && onOpen?.(other.id)} disabled={!onOpen}>
          {other?.title ?? 'gelöschtes Paper'} <small>{shortRef(other)}</small>
        </button>
      )}
      {incoming && other && (
        <button className="link link-target" onClick={() => onOpen?.(other.id)} disabled={!onOpen}>
          {other.title}
        </button>
      )}
      {evidence && (
        <blockquote
          className="link-evidence"
          style={{ borderLeftColor: colorOf(evidence.color).hex }}
          onClick={() => onEvidence?.(evidence)}
          title="Beleg im Text zeigen"
        >
          „{evidence.text}“ <small>S. {evidence.page}</small>
        </blockquote>
      )}
      {incoming ? (
        link.note && <p className="sb-comment">{link.note}</p>
      ) : (
        <input
          className="link-note"
          value={note}
          placeholder="Begründung / Notiz…"
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => note !== link.note && db.links.update(link.id, { note })}
        />
      )}
    </div>
  )
}

function LinkForm({
  paper,
  candidates,
  evidence,
  existing,
}: {
  paper: Paper
  candidates: Paper[]
  evidence: Annotation[]
  existing: PaperLink[]
}) {
  const [open, setOpen] = useState(false)
  const [type, setType] = useState<LinkType>('builds')
  const [to, setTo] = useState('')
  const [note, setNote] = useState('')
  const [ev, setEv] = useState('')
  const others = candidates.filter((p) => p.id !== paper.id).sort((a, b) => a.title.localeCompare(b.title))
  const dup = existing.some((l) => l.to === to && l.type === type)

  if (!open)
    return (
      <button className="btn full" onClick={() => setOpen(true)} disabled={!others.length}>
        <Icon name="plus" size={15} /> Bezug hinzufügen
      </button>
    )

  const save = async () => {
    if (!to || dup) return
    await db.links.add({ id: uid(), from: paper.id, to, type, note: note.trim(), evidenceId: ev || null, createdAt: Date.now() })
    setOpen(false)
    setTo('')
    setNote('')
    setEv('')
  }

  return (
    <div className="link-form" onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && save()}>
      <div className="link-sentence">
        <b>Dieses Paper</b>
        <select value={type} onChange={(e) => setType(e.target.value as LinkType)} autoFocus>
          {LINK_TYPES.map((t) => (
            <option key={t.key} value={t.key}>
              {t.label}
            </option>
          ))}
        </select>
      </div>
      <select value={to} onChange={(e) => setTo(e.target.value)}>
        <option value="">— Paper wählen —</option>
        {others.map((p) => (
          <option key={p.id} value={p.id}>
            {p.title.slice(0, 70)} {p.year && `(${p.year})`}
          </option>
        ))}
      </select>
      {evidence.length > 0 && (
        <select value={ev} onChange={(e) => setEv(e.target.value)}>
          <option value="">Beleg (optional): keine Markierung</option>
          {evidence
            .sort((a, b) => a.page - b.page)
            .map((a) => (
              <option key={a.id} value={a.id}>
                S. {a.page}: {(a.text ?? '').slice(0, 60)}
              </option>
            ))}
        </select>
      )}
      <textarea rows={2} placeholder="Warum? z.B. „widerlegt die Annahme aus Abschnitt 3“" value={note} onChange={(e) => setNote(e.target.value)} />
      {dup && <small className="warn-text">Dieser Bezug existiert bereits.</small>}
      <div className="flash-btns">
        <button className="btn" onClick={() => setOpen(false)}>
          Abbrechen
        </button>
        <button className="btn primary" disabled={!to || dup} onClick={save}>
          Speichern
        </button>
      </div>
    </div>
  )
}

/** Inhaltlich ähnliche Papers (charakteristische Begriffe) – mit einem Klick als „verwandt mit“ übernehmen. */
function SimilarPapers({ paper, candidates, existing, onOpen }: { paper: Paper; candidates: Paper[]; existing: PaperLink[]; onOpen?: (id: string) => void }) {
  const [list, setList] = useState<{ paperId: string; score: number; shared: string[] }[] | null>(null)
  const [open, setOpen] = useState(false)
  const byId = new Map(candidates.map((p) => [p.id, p]))
  const load = async () => {
    setOpen(!open)
    if (list) return
    const scope = paper.projectId ? `?projectId=${paper.projectId}` : ''
    setList(await fetch(`/api/similar/${paper.id}${scope}`).then((r) => r.json()))
  }
  const linked = (id: string) => existing.some((l) => (l.from === paper.id && l.to === id) || (l.to === paper.id && l.from === id))
  return (
    <div className="similar">
      <button className="link" onClick={load}>
        {open ? '▾' : '▸'} Ähnliche Papers (nach Inhalt)
      </button>
      {open && !list && <p className="muted pad">Vergleiche…</p>}
      {open && list && !list.length && <p className="muted pad">Keine ähnlichen Papers gefunden.</p>}
      {open &&
        list?.map((s) => {
          const p = byId.get(s.paperId)
          if (!p) return null
          return (
            <div key={s.paperId} className="similar-row">
              <span className="sim-score" title="Ähnlichkeit">
                {Math.round(s.score * 100)}%
              </span>
              <div>
                <button className="link link-target" onClick={() => onOpen?.(p.id)} disabled={!onOpen}>
                  {p.title}
                </button>
                <small className="muted">gemeinsam: {s.shared.join(', ')}</small>
              </div>
              {linked(p.id) ? (
                <small className="ok-text">✓</small>
              ) : (
                <button
                  className="cite-btn"
                  title="Als Bezug „verwandt mit“ übernehmen"
                  onClick={() => db.links.add({ id: uid(), from: paper.id, to: p.id, type: 'related', note: `inhaltlich ähnlich: ${s.shared.slice(0, 4).join(', ')}`, evidenceId: null, createdAt: Date.now() })}
                >
                  + verwandt
                </button>
              )}
            </div>
          )
        })}
    </div>
  )
}
