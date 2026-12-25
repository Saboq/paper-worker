import { detectSourceId } from './cite'
import { db, type Paper } from './db'
import { openPdf } from './pdf'

/**
 * Volltext: Beim Import wird der Text jeder Seite einmal extrahiert und in IndexedDB
 * abgelegt. Die Suche läuft danach komplett lokal und braucht das PDF nicht mehr zu öffnen.
 */
export async function extractPages(data: ArrayBuffer): Promise<string[]> {
  const task = openPdf(data)
  try {
    const doc = await task.promise
    const pages: string[] = []
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent()
      let s = ''
      for (const it of tc.items) {
        if (!('str' in it)) continue
        s += it.str + (it.hasEOL ? '\n' : '')
      }
      pages.push(normalize(s))
    }
    return pages
  } finally {
    await task.destroy()
  }
}

/** Silbentrennung am Zeilenende auflösen ("contras-\ntive" → "contrastive"), Leerraum vereinheitlichen. */
export const normalize = (s: string) =>
  s
    .replace(/(\p{L})[-­]\n(\p{Ll})/gu, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()

/** Text eines Papers indexieren (idempotent) und dabei DOI/arXiv-ID erkennen. */
export async function indexPaper(paper: Paper, data?: ArrayBuffer): Promise<void> {
  const buf = data ?? (await db.files.get(paper.id))?.data
  if (!buf) return
  const pages = await extractPages(buf)
  const detected = detectSourceId(pages.slice(0, 2).join(' '))
  await db.transaction('rw', db.texts, db.papers, async () => {
    await db.texts.where('paperId').equals(paper.id).delete()
    await db.texts.bulkPut(pages.map((text, i) => ({ paperId: paper.id, page: i + 1, text })))
    await db.papers.update(paper.id, { indexed: true, detectedId: paper.detectedId || detected, pageCount: paper.pageCount || pages.length })
  })
}

let running: Promise<void> | null = null
/** Alle noch nicht indexierten Papers nachziehen (z.B. aus älteren Versionen oder Backups). */
export function ensureIndexed(onProgress?: (left: number) => void): Promise<void> {
  running ??= (async () => {
    try {
      const todo = await db.papers.filter((p) => !p.indexed).toArray()
      for (let i = 0; i < todo.length; i++) {
        onProgress?.(todo.length - i)
        try {
          await indexPaper(todo[i])
        } catch (e) {
          console.warn('Indexierung fehlgeschlagen', todo[i].title, e)
          await db.papers.update(todo[i].id, { indexed: true }) // nicht endlos erneut versuchen
        }
      }
      onProgress?.(0)
    } finally {
      running = null
    }
  })()
  return running
}
