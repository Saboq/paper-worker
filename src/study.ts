/**
 * Lernsitzung über alle Papers: Aus Steckbriefen und eigenen Fragen werden Karten,
 * fällige werden abwechselnd aus verschiedenen Papers abgefragt (Interleaving).
 */
import { BRIEF_SCHEMA, type Paper, type StudyCard } from './model.ts'

export interface Question {
  id: string
  paper: Paper
  question: string
  answer: string
  box: number
  due: number
  state: StudyCard // wird nach der Antwort gespeichert
}

/** Höchstzahl neuer (noch nie beantworteter) Karten je Sitzung, damit sie schaffbar bleibt. */
export const NEW_PER_SESSION = 12

export function allQuestions(papers: Paper[], cards: StudyCard[]): Question[] {
  const stored = new Map(cards.map((c) => [c.id, c]))
  const out: Question[] = []
  const add = (paper: Paper, question: string, answer: string, state: StudyCard) =>
    out.push({ id: state.id, paper, question, answer, box: state.box, due: state.due, state })

  for (const paper of papers) {
    // 1) Die W-Fragen des Steckbriefs – die Antwort wird immer aktuell aus dem Steckbrief gelesen
    for (const f of BRIEF_SCHEMA) {
      const answer = paper.brief?.[f.key]?.trim()
      if (!answer) continue
      const id = `${paper.id}:brief:${f.key}`
      add(paper, f.label, answer, stored.get(id) ?? { id, paperId: paper.id, box: 0, due: 0 })
    }
    // 2) Eigene bzw. vom Agenten angelegte Fragen
    for (const c of cards) if (c.paperId === paper.id && c.question) add(paper, c.question, c.answer ?? '', c)
  }
  return out
}

/** Fällige Karten: erst Wiederholungen, dann begrenzt neue – jeweils reihum über die Papers gemischt. */
export function buildQueue(questions: Question[], now: number): Question[] {
  const due = questions.filter((q) => q.due <= now)
  const reviews = due.filter((q) => q.due > 0)
  const fresh = due.filter((q) => q.due === 0)
  return [...interleave(reviews), ...interleave(fresh).slice(0, NEW_PER_SESSION)]
}

function interleave(list: Question[]): Question[] {
  const byPaper = new Map<string, Question[]>()
  for (const q of list) byPaper.set(q.paper.id, [...(byPaper.get(q.paper.id) ?? []), q])
  const piles = [...byPaper.values()]
  const out: Question[] = []
  for (let i = 0; out.length < list.length; i++) for (const p of piles) if (p[i]) out.push(p[i])
  return out
}
