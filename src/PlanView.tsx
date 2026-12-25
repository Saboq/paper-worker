import { go } from './App'
import { locale } from './lang'
import { citeInline } from './cite'
import { db, type Paper, type Project, type ReadingDay } from './db'
import { useLiveQuery } from './live'

const DAY = 864e5
const iso = (d: Date) => d.toLocaleDateString('sv-SE')
const fmtMin = (s: number) => (s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1).replace('.', ',')} h`)

/**
 * Leseplan: Aus Abgabedatum und verbleibenden Seiten wird ein Tagesziel berechnet.
 * Dazu: Lesezeit der letzten 14 Tage, Serie, Fortschritt und Zeitbedarf je Paper.
 */
export default function PlanView({ project, papers }: { project: Project; papers: Paper[] }) {
  const reading = useLiveQuery(() => db.reading.where('projectId').equals(project.id).toArray(), [project.id]) ?? []
  const annos = useLiveQuery(async () => {
    const ids = papers.map((p) => p.id)
    return ids.length ? db.annotations.where('paperId').anyOf(ids).toArray() : []
  }, [papers.map((p) => p.id).join()]) ?? []

  const today = iso(new Date())
  const remainingOf = (p: Paper) => (p.status === 'gelesen' ? 0 : Math.max(0, p.pageCount - Math.max(0, p.lastPage - 1)))
  const remaining = papers.reduce((s, p) => s + remainingOf(p), 0)
  const totalPages = papers.reduce((s, p) => s + p.pageCount, 0)
  const deadline = project.deadline ? new Date(project.deadline + 'T23:59:59') : null
  const daysLeft = deadline ? Math.max(1, Math.ceil((deadline.getTime() - Date.now()) / DAY)) : null

  // Tempo aus der eigenen Historie (Sekunden pro Seite), sonst Annahme 4 min/Seite
  const secs = reading.reduce((s, r) => s + r.seconds, 0)
  const pagesSeen = reading.reduce((s, r) => s + r.pages.length, 0)
  const secPerPage = pagesSeen >= 5 ? Math.min(900, Math.max(60, secs / pagesSeen)) : 240

  const todayDocs = reading.filter((r) => r.date === today)
  const todayPages = todayDocs.reduce((s, r) => s + r.pages.length, 0)
  const todaySecs = todayDocs.reduce((s, r) => s + r.seconds, 0)
  const perDay = daysLeft ? Math.ceil(remaining / daysLeft) : null
  const goalPct = perDay ? Math.min(100, Math.round((todayPages / Math.max(1, perDay)) * 100)) : 0

  // letzte 14 Tage
  const days = [...Array(14)].map((_, i) => iso(new Date(Date.now() - (13 - i) * DAY)))
  const byDay = new Map<string, number>()
  for (const r of reading) byDay.set(r.date, (byDay.get(r.date) ?? 0) + r.seconds)
  const maxDay = Math.max(600, ...days.map((d) => byDay.get(d) ?? 0))
  let streak = 0
  for (let i = 0; ; i++) {
    const d = iso(new Date(Date.now() - i * DAY))
    if (byDay.get(d)) streak++
    else if (i > 0 || d !== today) break
  }

  const timeBy = (pid: string) => reading.filter((r) => r.paperId === pid).reduce((s, r) => s + r.seconds, 0)

  // Reihenfolge für "Heute dran": angefangene zuerst, dann neue (kürzeste zuerst)
  const queue = papers
    .filter((p) => p.status !== 'gelesen')
    .sort((a, b) => (a.status === 'lese' ? 0 : 1) - (b.status === 'lese' ? 0 : 1) || remainingOf(a) - remainingOf(b))
  let budget = perDay ? Math.max(0, perDay - todayPages) : 0
  const todayPlan = queue
    .map((p) => {
      const take = Math.min(remainingOf(p), budget)
      budget -= take
      return { p, take }
    })
    .filter((x) => x.take > 0)

  return (
    <div className="plan">
      <div className="plan-today">
        <h2>{perDay !== null ? `Heute ${todayPages} von ${perDay} Seiten` : `Heute ${todayPages} Seiten`}</h2>
        {perDay !== null && (
          <div className="plan-bar">
            <div style={{ width: goalPct + '%' }} />
          </div>
        )}
        <p className="muted">
          {perDay === null
            ? 'Lege oben ein Abgabedatum fest, um ein Tagesziel zu bekommen.'
            : goalPct >= 100
              ? 'Tagesziel erreicht'
              : `Noch ${perDay - todayPages} Seiten, etwa ${fmtMin((perDay - todayPages) * secPerPage)}`}
        </p>
        <div className="facts">
          <span>{`${remaining} von ${totalPages} Seiten offen`}</span>
          <span>{`etwa ${fmtMin(remaining * secPerPage)} Lesezeit`}</span>
          {todaySecs > 0 && <span>{`heute ${fmtMin(todaySecs)} gelesen`}</span>}
          {streak > 1 && <span>{`${streak} Tage in Folge`}</span>}
        </div>
      </div>

      <section className="refs-block">
        <h3>Lesezeit der letzten 14 Tage</h3>
        <div className="week">
          {days.map((d) => {
            const v = byDay.get(d) ?? 0
            return (
              <div key={d} className={'week-day' + (d === today ? ' today' : '')} title={`${new Date(d).toLocaleDateString(locale())}: ${fmtMin(v)}`}>
                <div className="week-bar" style={{ height: `${(v / maxDay) * 100}%` }} />
                <small>{new Date(d).toLocaleDateString(locale(), { weekday: 'short' }).slice(0, 2)}</small>
              </div>
            )
          })}
        </div>
      </section>

      {todayPlan.length > 0 && (
        <section className="refs-block">
          <h3>Heute dran</h3>
          {todayPlan.map(({ p, take }) => (
            <div key={p.id} className="sugg-row">
              <span>
                <b>{p.title}</b> <span className="muted">{citeInline(p)}</span>
                <br />
                <small className="muted">
                  S. {p.lastPage}–{Math.min(p.pageCount, p.lastPage + take - 1)} · {take} Seiten ≈ {fmtMin(take * secPerPage)}
                </small>
              </span>
              <button className="cite-btn" onClick={() => go('/paper/' + p.id)}>
                Weiterlesen
              </button>
            </div>
          ))}
        </section>
      )}

      <section className="refs-block">
        <h3>Fortschritt je Paper</h3>
        <table className="plan-table">
          <thead>
            <tr>
              <th>Paper</th>
              <th>Fortschritt</th>
              <th>Gelesen</th>
              <th>Noch ≈</th>
              <th>Notizen</th>
            </tr>
          </thead>
          <tbody>
            {[...papers]
              .sort((a, b) => remainingOf(b) - remainingOf(a))
              .map((p) => {
                const pct = p.status === 'gelesen' ? 100 : Math.round(((p.lastPage - 1) / Math.max(1, p.pageCount)) * 100)
                return (
                  <tr key={p.id} onClick={() => go('/paper/' + p.id)}>
                    <td>
                      <b>{p.title}</b>
                      <br />
                      <small className="muted">{citeInline(p)}</small>
                    </td>
                    <td>
                      <div className="plan-bar small">
                        <div style={{ width: pct + '%' }} />
                      </div>
                      <small>{pct}%</small>
                    </td>
                    <td>{fmtMin(timeBy(p.id))}</td>
                    <td>{remainingOf(p) ? fmtMin(remainingOf(p) * secPerPage) : p.pageCount ? '✓' : '–'}</td>
                    <td>{annos.filter((a) => a.paperId === p.id && a.type !== 'ink').length}</td>
                  </tr>
                )
              })}
          </tbody>
        </table>
      </section>
    </div>
  )
}

export type { ReadingDay }
