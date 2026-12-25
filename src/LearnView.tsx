import { useEffect, useRef, useState } from 'react'
import { go } from './App'
import { db, type Paper } from './db'
import { useLiveQuery } from './live'
import { uid } from './model'
import { nextReview } from './srs'
import { allQuestions, buildQueue } from './study'

/** "Heute lernen": erst selbst erklären, dann mit der Antwort vergleichen. */
export default function LearnView({ papers }: { papers: Paper[] }) {
  const cards = useLiveQuery(() => db.cards.toArray(), [])
  const [now, setNow] = useState(() => Date.now())
  const [own, setOwn] = useState('')
  const [shown, setShown] = useState(false)
  const [done, setDone] = useState(0)
  const [adding, setAdding] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)

  const questions = cards ? allQuestions(papers, cards) : []
  const queue = buildQueue(questions, now)
  const q = queue[0]
  const mastered = questions.filter((x) => x.box >= 3).length

  useEffect(() => {
    setOwn('')
    setShown(false)
    input.current?.focus()
  }, [q?.id])

  async function rate(knew: boolean) {
    const t = Date.now()
    await db.cards.put({ ...q.state, ...nextReview(q.box, knew, t) })
    setNow(t)
    setDone((d) => d + 1)
  }

  useEffect(() => {
    if (!shown) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return
      if (e.key === '1') rate(false)
      if (e.key === '2') rate(true)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })

  if (!cards) return null

  return (
    <div className="study">
      <header>
        <h1>Heute lernen</h1>
        <p className="muted">
          {queue.length} offen · {done} beantwortet · {mastered} von {questions.length} gefestigt
        </p>
        <div className="study-bar">
          <div style={{ width: `${(mastered / Math.max(1, questions.length)) * 100}%` }} />
        </div>
      </header>

      {!q ? (
        <div className="study-card study-done">
          <h2>{questions.length ? 'Für heute fertig' : 'Noch keine Karten'}</h2>
          <p className="muted">
            {questions.length
              ? 'Komm später wieder – die Karten werden mit wachsendem Abstand fällig.'
              : 'Fülle bei einem Paper den Steckbrief aus oder lege unten eine eigene Frage an.'}
          </p>
        </div>
      ) : (
        <article className="study-card" key={q.id}>
          <button className="link" onClick={() => go('/paper/' + q.paper.id)}>
            {q.paper.title}
          </button>
          <h2>{q.question}</h2>
          <textarea
            ref={input}
            rows={4}
            value={own}
            readOnly={shown}
            placeholder="Erkläre es in eigenen Worten, bevor du die Antwort ansiehst…"
            onChange={(e) => setOwn(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && setShown(true)}
          />
          {shown ? (
            <>
              <div className="study-answer">{q.answer || 'Zu dieser Frage ist keine Antwort hinterlegt.'}</div>
              <p className="muted">Deckt sich deine Erklärung mit der Antwort?</p>
              <div className="study-btns">
                <button className="btn" onClick={() => rate(false)}>
                  Nochmal <kbd>1</kbd>
                </button>
                <button className="btn primary" onClick={() => rate(true)}>
                  Wusste ich <kbd>2</kbd>
                </button>
              </div>
            </>
          ) : (
            <div className="study-btns">
              <span className="muted">
                <kbd>⌘</kbd> <kbd>Enter</kbd>
              </span>
              <button className="btn primary" onClick={() => setShown(true)}>
                Antwort zeigen
              </button>
            </div>
          )}
        </article>
      )}

      {adding ? (
        <NewCard papers={papers} initial={q?.paper.id ?? papers[0]?.id} onClose={() => setAdding(false)} />
      ) : (
        papers.length > 0 && (
          <button className="btn ghost" onClick={() => setAdding(true)}>
            Eigene Frage anlegen
          </button>
        )
      )}
    </div>
  )
}

function NewCard({ papers, initial, onClose }: { papers: Paper[]; initial: string; onClose: () => void }) {
  const [paperId, setPaperId] = useState(initial)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  return (
    <form
      className="study-card study-new"
      onSubmit={async (e) => {
        e.preventDefault()
        if (!question.trim()) return
        await db.cards.put({ id: uid(), paperId, question: question.trim(), answer: answer.trim(), box: 0, due: 0 })
        onClose()
      }}
    >
      <select value={paperId} onChange={(e) => setPaperId(e.target.value)}>
        {papers.map((p) => (
          <option key={p.id} value={p.id}>
            {p.title}
          </option>
        ))}
      </select>
      <input autoFocus placeholder="Frage" value={question} onChange={(e) => setQuestion(e.target.value)} />
      <textarea rows={3} placeholder="Antwort" value={answer} onChange={(e) => setAnswer(e.target.value)} />
      <div className="study-btns">
        <button type="button" className="btn ghost" onClick={onClose}>
          Abbrechen
        </button>
        <button className="btn primary">Speichern</button>
      </div>
    </form>
  )
}
