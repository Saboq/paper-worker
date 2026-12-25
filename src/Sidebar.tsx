import { resolveValue } from './merge'
import { useLiveQuery } from './live'
import { useEffect, useMemo, useRef, useState } from 'react'
import { COLORS, colorOf } from './colors'
import { go } from './App'
import { citeInline, citeKey, copyText, fullReference, parseSourceId, quoteWithCite, toBibtex } from './cite'
import { BRIEF_SCHEMA, db, normalizePaper, SaveConflict, type Annotation, type Brief, type EntryType, type Paper, type ReadStatus, type Source } from './db'
import { download, paperToMarkdown, safeName } from './export'
import Icon from './Icon'
import Tabs from './Tabs'
import PaperLinks from './Links'
import Graphics from './Graphics'
import { lookupMeta } from './meta'
import type { PDFDocumentProxy } from './pdf'
import { nextReview } from './srs'

type Tab = 'notes' | 'brief' | 'graphics' | 'links' | 'outline' | 'learn'

interface Props {
  paper: Paper
  annos: Annotation[]
  doc: PDFDocumentProxy | null
  activeId: string | null
  onJump: (page: number, y?: number, id?: string) => void
  onUpdate: (id: string, patch: Partial<Annotation>) => void
}

export default function Sidebar(p: Props) {
  const [tab, setTab] = useState<Tab>('notes')
  const tabs: [Tab, string, string][] = [
    ['notes', 'Notizen', 'list'],
    ['brief', 'Steckbrief', 'edit'],
    ['graphics', 'Grafiken', 'chart'],
    ['links', 'Bezüge', 'link'],
    ['outline', 'Inhalt', 'book'],
    ['learn', 'Lernen', 'cards'],
  ]
  const candidates = useLiveQuery(
    () => (p.paper.projectId ? db.papers.where('projectId').equals(p.paper.projectId).toArray() : db.papers.toArray()),
    [p.paper.projectId],
  )
  return (
    <aside className="sidebar">
      <Tabs className="side-tabs" tabs={tabs} main={3} value={tab} onChange={setTab} />
      <div className="sb-body">
        {tab === 'notes' && <NotesTab {...p} />}
        {tab === 'brief' && <BriefTab paper={p.paper} annos={p.annos} />}
        {tab === 'graphics' && <Graphics papers={[p.paper]} paper={p.paper} />}
        {tab === 'links' && (
          <PaperLinks
            paper={p.paper}
            candidates={candidates ?? []}
            onOpen={(id) => go('/paper/' + id)}
            onEvidence={(a) => p.onJump(a.page, a.rects?.[0]?.y, a.id)}
          />
        )}
        {tab === 'outline' && <OutlineTab doc={p.doc} onJump={p.onJump} />}
        {tab === 'learn' && <LearnTab annos={p.annos} onUpdate={p.onUpdate} onJump={p.onJump} />}
      </div>
    </aside>
  )
}

/* ---------------- Notizen / Markierungen ---------------- */

function NotesTab({ annos, activeId, onJump, paper }: Props) {
  const [q, setQ] = useState('')
  const [colors, setColors] = useState<Set<string>>(new Set())
  const activeRef = useRef<HTMLDivElement>(null)

  const items = useMemo(() => {
    const ql = q.trim().toLowerCase()
    return annos
      .filter((a) => a.type !== 'ink')
      .filter((a) => !colors.size || colors.has(a.color))
      .filter((a) => !ql || `${a.text ?? ''} ${a.comment ?? ''}`.toLowerCase().includes(ql))
      .sort((a, b) => a.page - b.page || y(a) - y(b))
  }, [annos, q, colors])

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [activeId])

  let lastPage = 0
  return (
    <div>
      <div className="sb-search">
        <Icon name="search" size={15} />
        <input placeholder="In Notizen suchen…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="chip-row">
        {COLORS.map((c) => {
          const n = annos.filter((a) => a.color === c.key && a.type !== 'ink').length
          return (
            <button
              key={c.key}
              className={'chip' + (colors.has(c.key) ? ' on' : '')}
              style={{ ['--c' as string]: c.hex }}
              onClick={() => {
                const s = new Set(colors)
                if (s.has(c.key)) s.delete(c.key)
                else s.add(c.key)
                setColors(s)
              }}
            >
              <i /> {c.label} <b>{n}</b>
            </button>
          )
        })}
      </div>
      {!items.length && (
        <p className="muted pad">
          Noch nichts markiert. Wähle Text aus und drücke <kbd>1</kbd>–<kbd>5</kbd> oder <kbd>C</kbd> für einen Kommentar.
        </p>
      )}
      {items.map((a) => {
        const header = a.page !== lastPage
        lastPage = a.page
        return (
          <div key={a.id}>
            {header && <div className="sb-page">Seite {a.page}</div>}
            <div
              ref={a.id === activeId ? activeRef : undefined}
              className={'sb-item' + (a.id === activeId ? ' active' : '')}
              style={{ borderLeftColor: colorOf(a.color).hex }}
              onClick={() => onJump(a.page, y(a), a.id)}
            >
              {a.type === 'highlight' && <div className="sb-quote">{a.text}</div>}
              {a.type === 'clip' && (
                <>
                  {a.image && <img className="sb-clip" src={a.image} alt="" />}
                  <div className="sb-quote">{a.caption || 'Ausschnitt'}</div>
                </>
              )}
              {a.comment && <div className="sb-comment">{a.comment}</div>}
              {a.type === 'note' && !a.comment && <div className="muted">(leere Notiz)</div>}
              {a.id === activeId && (
                <label className="note-private" title="Private Notizen kommen nie in das verbundene Git-Repository" onClick={(e) => e.stopPropagation()}>
                  <input type="checkbox" checked={!!a.private} onChange={(e) => db.annotations.update(a.id, { private: e.target.checked })} /> privat
                </label>
              )}
              {a.type === 'highlight' && (
                <button
                  className="cite-btn"
                  title="Wörtliches Zitat mit Beleg kopieren"
                  onClick={(e) => {
                    e.stopPropagation()
                    copyText(quoteWithCite(a, paper), 'Zitat kopiert')
                  }}
                >
                  <Icon name="quote" size={13} /> {citeInline(paper, a.page)}
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

const y = (a: Annotation) => a.rects?.[0]?.y ?? a.pos?.y ?? 0

/* ---------------- Steckbrief ---------------- */

export const BRIEF_FIELDS: [keyof Brief, string, string][] = BRIEF_SCHEMA.map((f) => [f.key, f.label, f.hint])

const FIELD_LABEL: Record<string, string> = { title: 'Titel', authors: 'Autor:innen', year: 'Jahr', tags: 'Tags', source: 'Quelle', projectId: 'Projekt' }
const fieldLabel = (path: string) => {
  const [k, sub] = path.split('.')
  if (k === 'brief') return `„${BRIEF_SCHEMA.find((f) => f.key === sub)?.label ?? sub}“`
  return FIELD_LABEL[k] ?? k
}

function BriefTab({ paper, annos }: { paper: Paper; annos: Annotation[] }) {
  const projects = useLiveQuery(() => db.projects.orderBy('createdAt').toArray(), [])
  // Papers aus API/MCP können Felder auslassen – der Steckbrief braucht sie vollständig
  const [draft, setDraft] = useState(() => normalizePaper(paper))
  const timer = useRef(0)
  const base = useRef(normalizePaper(paper)) // letzter bekannter Stand auf dem Server
  const pendingRef = useRef<Partial<Paper>>({})
  const [conflict, setConflict] = useState<{ theirs: Record<string, unknown>; mine: Partial<Paper>; paths: string[] } | null>(null)
  const conflictRef = useRef(conflict)
  conflictRef.current = conflict
  // Neues Paper oder Änderungen von Agenten: übernehmen, solange hier nichts Ungespeichertes liegt
  useEffect(() => {
    if (Object.keys(pendingRef.current).length || conflictRef.current) return
    base.current = normalizePaper(paper)
    setDraft(base.current)
  }, [paper])

  const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]])) as Partial<Paper>
  const flush = async () => {
    const ch = pendingRef.current
    const keys = Object.keys(ch)
    if (!keys.length) return
    pendingRef.current = {}
    try {
      const merged = (await db.papers.updateFrom(paper.id, ch, pick(base.current as unknown as Record<string, unknown>, keys))) as Record<string, unknown>
      // Neuer Ausgangsstand; tippe ich im selben Feld schon weiter, gilt meine gesendete Fassung als Basis
      const still = pendingRef.current as Record<string, unknown>
      base.current = { ...base.current, ...ch, ...Object.fromEntries(Object.entries(merged).filter(([k]) => !(k in still))) }
      const show = Object.entries(merged).filter(([k]) => !(k in still))
      if (show.length) setDraft((d) => ({ ...d, ...Object.fromEntries(show) }))
    } catch (e) {
      if (!(e instanceof SaveConflict)) throw e
      pendingRef.current = { ...ch, ...pendingRef.current }
      setConflict({ theirs: e.current, mine: ch, paths: e.conflicts })
    }
  }
  const patch = (ch: Partial<Paper>) => {
    const next = { ...draft, ...ch }
    setDraft(next)
    // Änderungen sammeln, damit schnelle Folgeeingaben in anderen Feldern nicht verloren gehen
    pendingRef.current = { ...pendingRef.current, ...ch }
    clearTimeout(timer.current)
    if (!conflictRef.current) timer.current = window.setTimeout(flush, 350) // bei offenem Konflikt erst entscheiden
  }
  const resolve = (how: 'theirs' | 'mine' | 'both') => {
    if (!conflict) return
    const mine = pendingRef.current as Record<string, unknown>
    const b = base.current as unknown as Record<string, unknown>
    const next = Object.fromEntries(Object.keys(mine).map((k) => [k, k in conflict.theirs ? resolveValue(k, b[k], mine[k], conflict.theirs[k], how) : mine[k]]))
    base.current = { ...base.current, ...conflict.theirs }
    setConflict(null)
    setDraft((d) => ({ ...d, ...next }))
    pendingRef.current = next as Partial<Paper>
    flush()
  }
  const setSource = (s: Partial<Source>) => patch({ source: { ...draft.source, ...s } })
  // ausstehende Änderungen beim Verlassen sofort speichern
  const latest = useRef(draft)
  latest.current = draft
  useEffect(
    () => () => {
      clearTimeout(timer.current)
      // Nur wirklich Geändertes speichern, vom bekannten Stand aus – und bei Konflikt beide Fassungen behalten
      const ch = pendingRef.current as Record<string, unknown>
      const keys = Object.keys(ch)
      if (!keys.length) return
      const b = base.current as unknown as Record<string, unknown>
      db.papers.updateFrom(latest.current.id, ch, pick(b, keys)).catch((e) => {
        if (e instanceof SaveConflict) db.papers.update(latest.current.id, Object.fromEntries(keys.map((k) => [k, resolveValue(k, b[k], ch[k], e.current[k], 'both')])))
      })
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  )

  return (
    <div className="brief">
      {conflict && (
        <div className="save-conflict" role="alert">
          <div>
            <b>Gleichzeitig geändert:</b> {conflict.paths.map(fieldLabel).join(', ')}. Deine Fassung ist noch nicht gespeichert.
          </div>
          <div className="study-btns">
            <button className="btn primary" onClick={() => resolve('both')} title="Beide Texte markiert untereinander – du räumst dann selbst auf">
              Beide behalten
            </button>
            <button className="btn ghost" onClick={() => resolve('theirs')}>
              Andere Fassung
            </button>
            <button className="btn ghost" onClick={() => resolve('mine')}>
              Meine behalten
            </button>
          </div>
        </div>
      )}
      <SourceLookup draft={draft} onApply={patch} />
      <label>
        Titel
        <input value={draft.title} onChange={(e) => patch({ title: e.target.value })} />
      </label>
      <div className="row2">
        <label>
          Autor:innen <small>(Vorname Nachname; …)</small>
          <input
            value={draft.authors}
            placeholder="Ada Lovelace; Alan Turing"
            onChange={(e) => patch({ authors: e.target.value })}
          />
        </label>
        <label className="narrow">
          Jahr
          <input value={draft.year} onChange={(e) => patch({ year: e.target.value })} />
        </label>
      </div>
      <div className="row2">
        <label>
          Projekt
          <select
            value={draft.projectId ?? ''}
            onChange={(e) => {
              const v = e.target.value || null
              setDraft({ ...draft, projectId: v })
              db.papers.update(paper.id, { projectId: v })
            }}
          >
            <option value="">— kein Projekt —</option>
            {projects?.map((pr) => (
              <option key={pr.id} value={pr.id}>
                {pr.name}
              </option>
            ))}
          </select>
        </label>
        <label className="narrow">
          Status
          <select
            value={draft.status}
            onChange={(e) => {
              const v = e.target.value as ReadStatus
              setDraft({ ...draft, status: v })
              db.papers.update(paper.id, { status: v })
            }}
          >
            <option value="neu">Neu</option>
            <option value="lese">In Arbeit</option>
            <option value="gelesen">Durchgearbeitet</option>
          </select>
        </label>
      </div>
      <label>
        Tags <small>(mit Komma trennen)</small>
        <input
          defaultValue={draft.tags.join(', ')}
          key={paper.id}
          placeholder="z.B. transformer, benchmark, kapitel-3"
          onChange={(e) =>
            patch({
              tags: e.target.value
                .split(',')
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean),
            })
          }
        />
      </label>
      <details className="source-details">
        <summary>Bibliografische Angaben</summary>
        <div className="row2">
          <label>
            Typ
            <select value={draft.source.entryType} onChange={(e) => setSource({ entryType: e.target.value as EntryType })}>
              <option value="article">Zeitschriftenartikel</option>
              <option value="inproceedings">Konferenzbeitrag</option>
              <option value="misc">Preprint / Sonstiges</option>
              <option value="book">Buch</option>
              <option value="techreport">Technischer Bericht</option>
              <option value="phdthesis">Dissertation</option>
            </select>
          </label>
          <label className="narrow">
            Seiten
            <input value={draft.source.pages} placeholder="1–12" onChange={(e) => setSource({ pages: e.target.value })} />
          </label>
        </div>
        <label>
          Journal / Konferenz / Verlag
          <input value={draft.source.venue} onChange={(e) => setSource({ venue: e.target.value })} />
        </label>
        <div className="row2">
          <label>
            Band
            <input value={draft.source.volume} onChange={(e) => setSource({ volume: e.target.value })} />
          </label>
          <label>
            Heft
            <input value={draft.source.issue} onChange={(e) => setSource({ issue: e.target.value })} />
          </label>
        </div>
        <div className="row2">
          <label>
            DOI
            <input value={draft.source.doi} onChange={(e) => setSource({ doi: e.target.value.trim() })} />
          </label>
          <label>
            arXiv
            <input value={draft.source.arxiv} onChange={(e) => setSource({ arxiv: e.target.value.trim() })} />
          </label>
        </div>
        <label>
          Zitierschlüssel <small>(leer = automatisch)</small>
          <input value={draft.source.citeKey} placeholder={citeKey({ ...draft, source: { ...draft.source, citeKey: '' } })} onChange={(e) => setSource({ citeKey: e.target.value.trim() })} />
        </label>
      </details>

      <CitePanel paper={draft} />

      <hr />
      {BRIEF_FIELDS.map(([k, label, ph]) => (
        <label key={k}>
          {label}
          <AutoText value={draft.brief[k]} placeholder={ph} onChange={(v) => patch({ brief: { ...draft.brief, [k]: v } })} />
        </label>
      ))}
      <button
        className="btn ghost full"
        onClick={() => download(safeName(draft.title) + '.md', paperToMarkdown(draft, annos))}
      >
        <Icon name="download" size={15} /> Als Markdown exportieren
      </button>
    </div>
  )
}

/** DOI / arXiv-ID eingeben → Titel, Autor:innen, Jahr, Venue automatisch übernehmen. */
function SourceLookup({ draft, onApply }: { draft: Paper; onApply: (ch: Partial<Paper>) => void }) {
  const known = draft.source.doi || (draft.source.arxiv && `arXiv:${draft.source.arxiv}`) || ''
  const detected = draft.detectedId.replace(/^doi:/, '').replace(/^arxiv:/, 'arXiv:')
  const [input, setInput] = useState(known || detected)
  const [state, setState] = useState<{ kind: 'idle' | 'busy' | 'ok' | 'err'; msg?: string }>({ kind: 'idle' })
  const valid = !!parseSourceId(input)

  const run = async () => {
    setState({ kind: 'busy' })
    try {
      const m = await lookupMeta(input)
      onApply({
        title: m.title || draft.title,
        authors: m.authors || draft.authors,
        year: m.year || draft.year,
        source: { ...draft.source, ...Object.fromEntries(Object.entries(m.source).filter(([, v]) => v)) },
      })
      setState({ kind: 'ok', msg: 'Metadaten übernommen.' })
    } catch (e) {
      setState({ kind: 'err', msg: e instanceof Error ? e.message : String(e) })
    }
  }

  return (
    <div className="lookup">
      <div className="lookup-title">
        <Icon name="quote" size={15} /> Quelle
      </div>
      {!known && detected && input === detected && (
        <small className="lookup-hint">Im PDF gefunden: {detected}</small>
      )}
      <div className="lookup-row">
        <input
          value={input}
          placeholder="DOI oder arXiv-ID, z.B. 10.18653/v1/N19-1423"
          onChange={(e) => {
            setInput(e.target.value)
            setState({ kind: 'idle' })
          }}
          onKeyDown={(e) => e.key === 'Enter' && valid && run()}
        />
        <button className="btn primary" disabled={!valid || state.kind === 'busy'} onClick={run}>
          {state.kind === 'busy' ? 'Hole…' : 'Holen'}
        </button>
      </div>
      {state.msg && <small className={state.kind === 'err' ? 'warn-text' : 'ok-text'}>{state.msg}</small>}
    </div>
  )
}

/** Fertige Zitate zum Kopieren: Kurzzitat, Literaturangabe, BibTeX, \cite{}. */
function CitePanel({ paper }: { paper: Paper }) {
  const bib = toBibtex(paper)
  const ref = fullReference(paper)
  return (
    <div className="cite-panel">
      <div className="cite-line">
        <code>{citeInline(paper)}</code>
        <button className="cite-btn" onClick={() => copyText(citeInline(paper), 'Kurzzitat kopiert')}>
          Kopieren
        </button>
      </div>
      <div className="cite-ref">{ref}</div>
      <div className="cite-actions">
        <button className="cite-btn" onClick={() => copyText(ref, 'Literaturangabe kopiert')}>
          Literaturangabe
        </button>
        <button className="cite-btn" onClick={() => copyText(bib, 'BibTeX kopiert')}>
          BibTeX
        </button>
        <button className="cite-btn" onClick={() => copyText(`\\cite{${citeKey(paper)}}`, 'LaTeX-Zitat kopiert')}>
          \cite{'{'}
          {citeKey(paper)}
          {'}'}
        </button>
      </div>
    </div>
  )
}

export function AutoText(props: { value: string; placeholder?: string; onChange: (v: string) => void; minRows?: number }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 2 + 'px'
  }, [props.value])
  return (
    <textarea
      ref={ref}
      rows={props.minRows ?? 2}
      value={props.value}
      placeholder={props.placeholder}
      onChange={(e) => props.onChange(e.target.value)}
    />
  )
}

/* ---------------- Inhaltsverzeichnis ---------------- */

interface OItem {
  title: string
  page: number | null
  items: OItem[]
}

function OutlineTab({ doc, onJump }: { doc: PDFDocumentProxy | null; onJump: Props['onJump'] }) {
  const [items, setItems] = useState<OItem[] | null>(null)
  useEffect(() => {
    if (!doc) return
    let dead = false
    ;(async () => {
      const raw = (await doc.getOutline()) ?? []
      const resolve = async (nodes: typeof raw): Promise<OItem[]> =>
        Promise.all(
          nodes.map(async (n) => {
            let page: number | null = null
            try {
              const dest = typeof n.dest === 'string' ? await doc.getDestination(n.dest) : n.dest
              if (dest?.[0]) page = (await doc.getPageIndex(dest[0])) + 1
            } catch {
              /* ungültiges Ziel */
            }
            return { title: n.title, page, items: await resolve(n.items ?? []) }
          }),
        )
      const res = await resolve(raw)
      if (!dead) setItems(res)
    })()
    return () => {
      dead = true
    }
  }, [doc])

  if (!items) return <p className="muted pad">Lade…</p>
  if (!items.length) return <p className="muted pad">Dieses PDF hat kein eingebettetes Inhaltsverzeichnis.</p>
  const render = (list: OItem[], depth: number) =>
    list.map((it, i) => (
      <div key={i}>
        <button
          className="outline-item"
          style={{ paddingLeft: 10 + depth * 14 }}
          disabled={!it.page}
          onClick={() => it.page && onJump(it.page)}
        >
          <span>{it.title}</span>
          {it.page && <small>{it.page}</small>}
        </button>
        {render(it.items, depth + 1)}
      </div>
    ))
  return <div className="outline">{render(items, 0)}</div>
}

/* ---------------- Lernen (Karteikasten) ---------------- */

function LearnTab({ annos, onUpdate, onJump }: Pick<Props, 'annos' | 'onUpdate' | 'onJump'>) {
  const [now] = useState(() => Date.now())
  const [shown, setShown] = useState(false)
  const [done, setDone] = useState(0)
  const cards = annos.filter((a) => a.type === 'highlight' && a.text)
  const due = cards.filter((a) => (a.due ?? 0) <= now).sort((a, b) => (a.box ?? 0) - (b.box ?? 0) || a.page - b.page)
  const card = due[0]

  const answer = (knew: boolean) => {
    const r = nextReview(card.box ?? 0, knew, Date.now())
    onUpdate(card.id, r)
    setShown(false)
    setDone((d) => d + 1)
  }

  if (!cards.length)
    return (
      <p className="muted pad">
        Markiere Stellen im Text – jede Markierung wird zur Lernkarte. Der Kommentar ist die Frage, der markierte Text die
        Antwort.
      </p>
    )

  const boxes = [0, 1, 2, 3, 4, 5].map((b) => cards.filter((c) => Math.min(c.box ?? 0, 5) === b).length)

  return (
    <div className="learn">
      <div className="boxes">
        {boxes.map((n, i) => (
          <div key={i} className="box" title={`Fach ${i}: ${n} Karten`}>
            <div className="box-bar" style={{ height: `${(n / cards.length) * 100}%` }} />
            <small>{i}</small>
          </div>
        ))}
      </div>
      <p className="muted">
        {due.length} fällig · {done} in dieser Sitzung
      </p>
      {card ? (
        <div className="flash" style={{ borderTopColor: colorOf(card.color).hex }}>
          <div className="flash-meta">
            {colorOf(card.color).label} · S. {card.page}
          </div>
          <div className="flash-q">
            {card.comment?.trim() || `Welche ${colorOf(card.color).label} steht auf Seite ${card.page}?`}
          </div>
          {shown ? (
            <>
              <div className="flash-a">{card.text}</div>
              <div className="flash-btns">
                <button className="btn" onClick={() => answer(false)}>
                  Nochmal
                </button>
                <button className="btn primary" onClick={() => answer(true)}>
                  Wusste ich
                </button>
              </div>
              <button className="link" onClick={() => onJump(card.page, card.rects?.[0]?.y, card.id)}>
                Im Text zeigen
              </button>
            </>
          ) : (
            <button className="btn full" onClick={() => setShown(true)}>
              Antwort zeigen
            </button>
          )}
        </div>
      ) : (
        <p className="pad">Alles wiederholt. Komm später wieder.</p>
      )}
    </div>
  )
}
