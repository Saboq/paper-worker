import { useEffect, useState } from 'react'
import { locale } from './lang'
import { go } from './App'
import { citeInline, copyText } from './cite'
import { db, uid, type Paper, type Reference } from './db'
import Icon from './Icon'
import { useLiveQuery } from './live'
import { citationsOf, findOA, importOA, refreshCitationCounts, type OAResult } from './remote'
import { titleKeyClient } from './bibimportKey'

interface Missing {
  ref: Reference
  count: number
  citedBy: string[]
}
interface Analysis {
  refs: Reference[]
  cites: string[]
}

/**
 * Literaturverzeichnis-Abgleich:
 *  - Vorschläge: Paper A zitiert Paper B (beide im Projekt) → Bezug „baut auf“ mit einem Klick
 *  - Lücken: Werke, die mehrere deiner Papers zitieren, die dir aber fehlen
 *  - Je Paper: ausgelesenes Literaturverzeichnis, ✓ = schon in deiner Bibliothek
 */
export default function RefsView({ projectId, papers }: { projectId: string; papers: Paper[] }) {
  const [minCount, setMinCount] = useState(2)
  const [missing, setMissing] = useState<Missing[] | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [analysis, setAnalysis] = useState<Record<string, Analysis>>({})
  const [fetchState, setFetchState] = useState<Record<string, string>>({})
  const [bulk, setBulk] = useState('')
  const [citeFor, setCiteFor] = useState('')
  const [citing, setCiting] = useState<{ state: 'idle' | 'busy' | 'done' | 'err'; list: OAResult[]; msg?: string }>({ state: 'idle', list: [] })
  const [countState, setCountState] = useState('')
  const libKeys = new Set(papers.map((p) => titleKeyClient(p.title)))

  /** Fehlendes Werk holen: frei verfügbares PDF über arXiv/Semantic Scholar/Unpaywall, sonst nur Literaturangaben. */
  const fetchMissing = async (key: string, r: Reference) => {
    setFetchState((s) => ({ ...s, [key]: 'Suche…' }))
    try {
      const oa = await findOA({ doi: r.doi || undefined, arxiv: r.arxiv || undefined, title: r.title || undefined })
      if (!oa) return setFetchState((s) => ({ ...s, [key]: 'Nicht gefunden' }))
      setFetchState((s) => ({ ...s, [key]: oa.pdfUrl ? 'Lade PDF…' : 'Lege an…' }))
      const res = await importOA(oa, projectId)
      setFetchState((s) => ({ ...s, [key]: res.withPdf ? '✓ mit PDF' : '✓ ohne PDF (nicht frei verfügbar)' }))
    } catch (e) {
      setFetchState((s) => ({ ...s, [key]: 'Fehler: ' + (e instanceof Error ? e.message : e) }))
    }
  }
  const suggestions = useLiveQuery(
    () => fetch(`/api/projects/${projectId}/suggested-links`).then((r) => r.json() as Promise<{ from: string; to: string }[]>),
    [projectId],
  )
  const byId = new Map(papers.map((p) => [p.id, p]))
  const ids = papers.map((p) => p.id + (p.indexed ? '1' : '0')).join(',')

  useEffect(() => {
    setMissing(null)
    fetch(`/api/projects/${projectId}/missing-references?min=${minCount}`)
      .then((r) => r.json())
      .then(setMissing)
  }, [projectId, minCount, ids])

  useEffect(() => {
    let alive = true
    ;(async () => {
      const out: Record<string, Analysis> = {}
      for (const p of papers) out[p.id] = await fetch(`/api/refs/${p.id}`).then((r) => r.json())
      if (alive) setAnalysis(out)
    })()
    return () => {
      alive = false
    }
  }, [ids]) // eslint-disable-line react-hooks/exhaustive-deps

  const accept = (s: { from: string; to: string }) =>
    db.links.add({ id: uid(), from: s.from, to: s.to, type: 'builds', note: 'aus dem Literaturverzeichnis erkannt', evidenceId: null, createdAt: Date.now() })

  if (!papers.length) return <p className="muted pad">Noch keine Papers in diesem Projekt.</p>

  return (
    <div className="refs-view">
      <section className="refs-block">
        <h3>
          <Icon name="link" size={17} /> Vorgeschlagene Bezüge
        </h3>
        <p className="muted">Diese Papers zitieren sich gegenseitig – laut Literaturverzeichnis. Übernimm sie als „baut auf“ in die Zitationskarte.</p>
        {!suggestions?.length ? (
          <p className="muted pad">Keine neuen Vorschläge.</p>
        ) : (
          <>
            {suggestions.map((s) => (
              <div key={s.from + s.to} className="sugg-row">
                <span>
                  <b>{byId.get(s.from)?.title}</b> <span className="muted">{byId.get(s.from) && citeInline(byId.get(s.from)!)}</span>
                  <span className="sugg-arrow"> zitiert → </span>
                  <b>{byId.get(s.to)?.title}</b> <span className="muted">{byId.get(s.to) && citeInline(byId.get(s.to)!)}</span>
                </span>
                <button className="cite-btn" onClick={() => accept(s)}>
                  + „baut auf“
                </button>
              </div>
            ))}
            {suggestions.length > 1 && (
              <button className="btn" onClick={async () => { for (const s of suggestions) await accept(s) }}>
                Alle {suggestions.length} übernehmen
              </button>
            )}
          </>
        )}
      </section>

      <section className="refs-block">
        <h3>
          <Icon name="search" size={17} /> Lücken: häufig zitiert, aber nicht in deiner Bibliothek
        </h3>
        <div className="filters">
          <span className="muted">zitiert von mindestens</span>
          <select value={minCount} onChange={(e) => setMinCount(Number(e.target.value))}>
            {[1, 2, 3, 4].map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? 'Paper' : 'Papers'}
              </option>
            ))}
          </select>
        </div>
        {!!missing?.length && (
          <div className="filters">
            <button
              className="btn"
              disabled={!!bulk}
              onClick={async () => {
                const list = missing.slice(0, 60)
                for (let i = 0; i < list.length; i++) {
                  if (fetchState[String(i)]) continue
                  setBulk(`Hole ${i + 1}/${list.length}…`)
                  await fetchMissing(String(i), list[i].ref)
                }
                setBulk('')
              }}
            >
              {bulk || 'Alle holen'}
            </button>
            <span className="muted">Frei verfügbare Volltexte (arXiv, Semantic Scholar, Unpaywall) werden mit PDF importiert, die übrigen mit Literaturangaben.</span>
          </div>
        )}
        {missing === null ? (
          <p className="muted pad">Analysiere Literaturverzeichnisse…</p>
        ) : !missing.length ? (
          <p className="muted pad">Keine Lücken gefunden. (Erkannt werden nur Papers mit lesbarem Literaturverzeichnis.)</p>
        ) : (
          missing.slice(0, 60).map((m, i) => {
            const link = m.ref.doi
              ? `https://doi.org/${m.ref.doi}`
              : m.ref.arxiv
                ? `https://arxiv.org/abs/${m.ref.arxiv}`
                : `https://scholar.google.com/scholar?q=${encodeURIComponent(m.ref.title || m.ref.raw.slice(0, 120))}`
            return (
              <div key={i} className="miss-row">
                <span className="miss-count" title="Anzahl deiner Papers, die dieses Werk zitieren">
                  {m.count}×
                </span>
                <div className="miss-body">
                  <div className="miss-title">
                    {m.ref.title || m.ref.raw.slice(0, 140)} {m.ref.year && <span className="muted">({m.ref.year})</span>}
                  </div>
                  <small className="muted">zitiert von: {m.citedBy.map((id) => byId.get(id)?.title.slice(0, 50)).join(' · ')}</small>
                </div>
                {fetchState[String(i)] ? (
                  <small className={fetchState[String(i)].startsWith('✓') ? 'ok-text' : 'muted'}>{fetchState[String(i)]}</small>
                ) : (
                  <button className="cite-btn primary-ish" onClick={() => fetchMissing(String(i), m.ref)} title="Frei verfügbaren Volltext suchen und importieren">
                    Holen
                  </button>
                )}
                <a className="cite-btn" href={link} target="_blank" rel="noreferrer noopener">
                  {m.ref.doi || m.ref.arxiv ? 'Öffnen' : 'Suchen'}
                </a>
                <button className="cite-btn" title="DOI/arXiv-ID oder Eintrag kopieren" onClick={() => copyText(m.ref.doi || (m.ref.arxiv && 'arXiv:' + m.ref.arxiv) || m.ref.raw)}>
                  Kopieren
                </button>
              </div>
            )
          })
        )}
      </section>

      <section className="refs-block">
        <h3>
          <Icon name="link" size={17} /> Wer zitiert …? – neuere Arbeiten finden
        </h3>
        <div className="filters">
          <select value={citeFor} onChange={(e) => setCiteFor(e.target.value)}>
            <option value="">Paper wählen…</option>
            {papers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title.slice(0, 80)}
              </option>
            ))}
          </select>
          <button
            className="btn"
            disabled={!citeFor || citing.state === 'busy'}
            onClick={async () => {
              const p = byId.get(citeFor)!
              setCiting({ state: 'busy', list: [] })
              try {
                const r = await citationsOf({ doi: p.source.doi || undefined, arxiv: p.source.arxiv || undefined, title: p.title })
                setCiting({ state: 'done', list: r.citing, msg: r.paper ? `${r.paper.citationCount?.toLocaleString(locale()) ?? '?'} Zitationen insgesamt – die meistzitierten:` : 'Paper bei Semantic Scholar nicht gefunden.' })
              } catch (e) {
                setCiting({ state: 'err', list: [], msg: e instanceof Error ? e.message : String(e) })
              }
            }}
          >
            {citing.state === 'busy' ? 'Suche…' : 'Zitierende Arbeiten suchen'}
          </button>
          <span className="spacer" />
          <button
            className="btn ghost"
            disabled={!!countState}
            onClick={async () => {
              setCountState('Aktualisiere…')
              const n = await refreshCitationCounts(papers, (k) => setCountState(`${k} aktualisiert…`))
              setCountState('')
              alert(`Zitationszahlen für ${n} Papers aktualisiert.`)
            }}
            title="Zitationszahlen von Semantic Scholar holen (höchstens wöchentlich je Paper)"
          >
            {countState || 'Zitationszahlen aktualisieren'}
          </button>
        </div>
        {citing.msg && <p className={citing.state === 'err' ? 'warn-text' : 'muted'}>{citing.msg}</p>}
        {citing.list.map((c, i) => {
          const have = libKeys.has(titleKeyClient(c.title))
          const k = 'c' + i
          return (
            <div key={i} className="miss-row">
              <span className="miss-count" title="Zitationen dieser Arbeit">
                {c.citationCount ?? '–'}
              </span>
              <div className="miss-body">
                <div className="miss-title">
                  {c.title} {c.year && <span className="muted">({c.year})</span>}
                </div>
                <small className="muted">
                  {c.authors.split('; ').slice(0, 3).join(', ')}
                  {c.authors.split('; ').length > 3 && ' et al.'}
                  {c.venue && ` · ${c.venue}`}
                  {c.pdfUrl && ' · frei verfügbar'}
                </small>
              </div>
              {have ? (
                <small className="ok-text">✓ in Bibliothek</small>
              ) : fetchState[k] ? (
                <small className="muted">{fetchState[k]}</small>
              ) : (
                <button
                  className="cite-btn"
                  onClick={async () => {
                    setFetchState((s) => ({ ...s, [k]: 'Importiere…' }))
                    const r = await importOA(c, projectId).catch((e) => ({ error: String(e) }))
                    setFetchState((s) => ({ ...s, [k]: 'error' in r ? r.error : r.withPdf ? '✓ mit PDF' : '✓ ohne PDF' }))
                  }}
                >
                  Importieren
                </button>
              )}
            </div>
          )
        })}
      </section>

      <section className="refs-block">
        <h3>
          <Icon name="list" size={17} /> Literaturverzeichnisse je Paper
        </h3>
        {papers.map((p) => {
          const a = analysis[p.id]
          const inLib = a?.refs.filter((r) => r.matchedPaperId).length ?? 0
          return (
            <div key={p.id} className="refs-paper">
              <button className="refs-paper-head" onClick={() => setOpen(open === p.id ? null : p.id)}>
                <span>{open === p.id ? '▾' : '▸'}</span>
                <b>{p.title}</b>
                <span className="muted">
                  {a ? `${a.refs.length} Einträge · ${inLib} in deiner Bibliothek` : '…'}
                  {!p.indexed && ' · noch nicht indexiert'}
                </span>
              </button>
              {open === p.id && a && (
                <ol className="refs-list">
                  {!a.refs.length && <li className="muted">Kein Literaturverzeichnis erkannt.</li>}
                  {a.refs.map((r, i) => (
                    <li key={i} className={r.matchedPaperId ? 'in-lib' : ''}>
                      {r.matchedPaperId ? (
                        <button className="link" onClick={() => go('/paper/' + r.matchedPaperId)}>
                          ✓ {r.raw}
                        </button>
                      ) : (
                        r.raw
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )
        })}
      </section>
    </div>
  )
}
