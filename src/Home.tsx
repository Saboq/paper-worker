import { go, openPaper } from './App'
import { db, type Paper, type Project } from './db'
import Icon from './Icon'
import { useLiveQuery } from './live'
import { openPalette } from './Palette'
import { allQuestions, buildQueue } from './study'

/** Startseite: Wo war ich, was ist fällig, wann ist Abgabe – und ein Feld für alles andere. */
export default function Home({ papers, projects }: { papers: Paper[]; projects: Project[] }) {
  const cards = useLiveQuery(() => db.cards.toArray(), [])
  const hour = new Date().getHours()
  const greeting = hour < 11 ? 'Guten Morgen.' : hour < 18 ? 'Guten Tag.' : 'Guten Abend.'
  const recent = [...papers].sort((a, b) => b.openedAt - a.openedAt)
  const current = recent.find((p) => p.status === 'lese') ?? recent[0]
  const due = cards ? buildQueue(allQuestions(papers, cards), Date.now()).length : 0
  const today = new Date().toISOString().slice(0, 10)
  const next = projects.filter((p) => p.deadline >= today).sort((a, b) => a.deadline.localeCompare(b.deadline))[0]
  const days = next ? Math.round((Date.parse(next.deadline) - Date.parse(today)) / 864e5) : 0

  return (
    <div className="home">
      <h1>
        <span>{greeting}</span> <span>Wo machst du weiter?</span>
      </h1>
      <button className="ask" onClick={openPalette}>
        <Icon name="search" size={18} />
        <span>Paper, Textstelle oder Aktion suchen…</span>
        <kbd>⌘K</kbd>
      </button>
      <div className="home-cards">
        {current && (
          <button className="home-card" onClick={(e) => openPaper(current.id, e.currentTarget)}>
            <strong>Weiterlesen</strong>
            <small>
              S. {current.lastPage} · {current.title}
            </small>
          </button>
        )}
        {due > 0 && (
          <button className="home-card" onClick={() => go('/learn')}>
            <strong>{`${due} Fragen fällig`}</strong>
            <small>Kurz abfragen, damit es hängen bleibt</small>
          </button>
        )}
        {next && (
          <button className="home-card" onClick={() => go(`/project/${next.id}/plan`)}>
            <strong>{days === 0 ? 'Heute Abgabe' : days === 1 ? 'Noch 1 Tag' : `Noch ${days} Tage`}</strong>
            <small>{next.name}</small>
          </button>
        )}
        {!papers.length && (
          <button className="home-card" onClick={() => go('/papers')}>
            <strong>Erstes PDF hinzufügen</strong>
            <small>Ziehen, auswählen oder aus Zotero importieren</small>
          </button>
        )}
      </div>
      {recent.length > 1 && (
        <div className="home-recent">
          <h2>Zuletzt geöffnet</h2>
          {recent.slice(0, 5).map((p) => (
            <button key={p.id} onClick={(e) => openPaper(p.id, e.currentTarget)}>
              <span className="ellipsis">{p.title}</span>
              <small className="muted">{p.year}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
