import { useEffect, useRef, useState } from 'react'
import { go } from './App'
import { citeInline } from './cite'
import type { Paper } from './db'
import Icon from './Icon'
import { ensureIndexed } from './textindex'

/** Öffnet ein Paper an einer Trefferseite; der Reader hebt den Suchbegriff dort hervor. */
export function openAtHit(paperId: string, q: string, page: number) {
  sessionStorage.setItem('pw-find', JSON.stringify({ paperId, q, page }))
  go('/paper/' + paperId)
}

interface Segment {
  t: string
  hit?: boolean
}
interface Result {
  results: { paperId: string; score: number; hits: number; pages: { page: number; score: number; snippets: Segment[][] }[] }[]
  corrections: Record<string, string[]>
  mode: 'alle' | 'einige'
  notes: { annotationId: string; paperId: string; page: number; text: string; comment: string }[]
}

/**
 * Intelligente Volltextsuche (serverseitig, ohne KI-Modell):
 * Relevanz-Ranking, Wortformen, Tippfehler-Toleranz, Operatoren – plus Treffer in den eigenen Notizen.
 */
export default function SearchView({ papers, scopeLabel }: { papers: Paper[]; scopeLabel: string }) {
  const [q, setQ] = useState(() => sessionStorage.getItem('pw-last-search') ?? '')
  const [res, setRes] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false)
  const [help, setHelp] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const input = useRef<HTMLInputElement>(null)
  const byId = new Map(papers.map((p) => [p.id, p]))
  const ids = papers.map((p) => p.id).join(',')
  const missing = papers.filter((p) => !p.indexed).length

  useEffect(() => {
    input.current?.focus()
    ensureIndexed()
  }, [])

  useEffect(() => {
    sessionStorage.setItem('pw-last-search', q)
    if (q.trim().length < 2) return setRes(null)
    setBusy(true)
    const t = setTimeout(async () => {
      const r = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, paperIds: ids ? ids.split(',') : [] }),
      })
      setRes(r.ok ? await r.json() : null)
      setBusy(false)
    }, 200)
    return () => clearTimeout(t)
  }, [q, ids])

  // Begriff für die Hervorhebung im Reader: erste Phrase bzw. erstes Wort
  const findTerm = q.match(/"([^"]+)"/)?.[1] ?? q.replace(/(^|\s)-\S+/g, '').replace(/\b(ODER|OR)\b/g, '').replace(/\*/g, '').trim().split(/\s+/)[0] ?? ''
  const total = res?.results.reduce((s, r) => s + r.hits, 0) ?? 0

  return (
    <div className="search-view">
      <div className="big-search">
        <Icon name="search" size={20} />
        <input ref={input} value={q} placeholder={`Volltext durchsuchen – ${scopeLabel}`} onChange={(e) => setQ(e.target.value)} />
        {busy && <span className="muted">…</span>}
        <button className="link" onClick={() => setHelp(!help)}>
          {help ? 'Hilfe ausblenden' : 'Suchtipps'}
        </button>
      </div>
      {help && (
        <div className="search-help">
          <div>
            <kbd>membership inference</kbd> beide Begriffe, nach Relevanz sortiert
          </div>
          <div>
            <kbd>"training data"</kbd> genau diese Phrase
          </div>
          <div>
            <kbd>angriff ODER attack</kbd> eines von beiden
          </div>
          <div>
            <kbd>privacy -dedup*</kbd> ohne Seiten mit „dedup…“
          </div>
          <div>
            <kbd>memoriz*</kbd> alle Wörter, die so beginnen
          </div>
          <div className="muted">Wortformen (attack/attacks/attacking) und Tippfehler werden automatisch berücksichtigt. Fragen nach Bedeutung stellst du am besten Claude über MCP.</div>
        </div>
      )}
      <p className="muted search-hint">
        Durchsucht den Text aller PDFs und deine Notizen.
        {missing > 0 && <b> · {missing} Paper werden noch indexiert…</b>}
      </p>

      {res && Object.keys(res.corrections).length > 0 && (
        <p className="search-sum">
          Tippfehler berücksichtigt:{' '}
          {Object.entries(res.corrections).map(([k, v]) => (
            <span key={k}>
              „{k}“ → <b>{v.join(', ')}</b>{' '}
            </span>
          ))}
        </p>
      )}
      {res && (
        <p className="search-sum">
          {res.results.length ? (
            <>
              <b>{total}</b> Treffer in <b>{res.results.length}</b> von {papers.length} Papers, nach Relevanz sortiert
              {res.mode === 'einige' && <span className="muted"> · nicht alle Begriffe kommen gemeinsam vor – zeige Seiten mit einigen davon</span>}
            </>
          ) : (
            <span className="muted">Keine Treffer für „{q}“.</span>
          )}
        </p>
      )}

      {res && res.notes.length > 0 && (
        <section className="search-hit notes-hit">
          <header>
            <b>In deinen Markierungen & Notizen</b>
            <span className="hit-count">{res.notes.length}</span>
          </header>
          {res.notes.slice(0, 12).map((n) => (
            <button
              key={n.annotationId}
              className="snippet"
              onClick={() => {
                sessionStorage.setItem('pw-focus', JSON.stringify({ paperId: n.paperId, annoId: n.annotationId }))
                openAtHit(n.paperId, '', n.page)
              }}
            >
              <small>S. {n.page}</small>
              <span>
                {n.text && <>„{n.text.slice(0, 160)}“ </>}
                {n.comment && <i className="note-c">✎ {n.comment.slice(0, 160)}</i>}
                <span className="muted"> · {byId.get(n.paperId)?.title.slice(0, 50)}</span>
              </span>
            </button>
          ))}
        </section>
      )}

      {res?.results.map((h) => {
        const p = byId.get(h.paperId)
        if (!p) return null
        const open = expanded.has(h.paperId)
        const pages = open ? h.pages : h.pages.slice(0, 2)
        const max = res.results[0].score || 1
        return (
          <section key={h.paperId} className="search-hit">
            <header>
              <button className="link hit-title" onClick={() => openAtHit(p.id, findTerm, h.pages[0].page)}>
                {p.title}
              </button>
              <span className="relevance" title="Relevanz">
                <i style={{ width: `${Math.max(8, (h.score / max) * 100)}%` }} />
              </span>
            </header>
            <div className="hit-meta">
              <span className="muted">
                {citeInline(p)} · {h.hits} Treffer
              </span>
              <span className="hit-pages">
                Seiten:
                {h.pages.map((pg) => (
                  <button key={pg.page} className="page-chip" onClick={() => openAtHit(p.id, findTerm, pg.page)}>
                    {pg.page}
                  </button>
                ))}
              </span>
            </div>
            {pages.flatMap((pg) =>
              pg.snippets.map((segs, i) => (
                <button key={`${pg.page}-${i}`} className="snippet" onClick={() => openAtHit(p.id, segs.find((s) => s.hit)?.t ?? findTerm, pg.page)}>
                  <small>S. {pg.page}</small>
                  <span>{segs.map((s, j) => (s.hit ? <mark key={j}>{s.t}</mark> : s.t))}</span>
                </button>
              )),
            )}
            {h.pages.length > 2 && (
              <button
                className="link more"
                onClick={() => {
                  const n = new Set(expanded)
                  if (open) n.delete(h.paperId)
                  else n.add(h.paperId)
                  setExpanded(n)
                }}
              >
                {open ? 'weniger anzeigen' : `alle ${h.pages.length} Seiten anzeigen`}
              </button>
            )}
          </section>
        )
      })}
    </div>
  )
}
