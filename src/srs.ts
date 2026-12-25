/**
 * Karteikasten-Logik (Spaced Repetition) für den Lernmodus.
 *
 * Richtig beantwortet: ein Fach weiter, der Abstand verdoppelt sich (1, 2, 4, 8, 16 Tage).
 * Falsch: nur ein Fach zurück (ein Aussetzer löscht nicht den ganzen Fortschritt),
 * und die Karte kommt nach 10 Minuten noch in derselben Lernphase wieder.
 *
 * box: aktuelles Fach (0 = neu) · now: Zeitstempel in ms
 */
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE
/** Oberstes Fach; begrenzt den Abstand auf 16 Tage, damit vor einer Abgabe alles noch einmal drankommt. */
const MAX_BOX = 5
const RETRY = 10 * MINUTE

export function nextReview(box: number, knew: boolean, now: number): { box: number; due: number } {
  if (!knew) return { box: Math.max(0, Math.min(box, MAX_BOX) - 1), due: now + RETRY }
  const next = Math.min(box + 1, MAX_BOX)
  return { box: next, due: now + 2 ** (next - 1) * DAY }
}
