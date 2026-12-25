import { parentPort, workerData } from 'node:worker_threads'

/**
 * PDF-Text im eigenen Thread auslesen. Läuft getrennt vom Server, damit ein defektes oder
 * bösartiges PDF den Server nie blockiert; der Aufrufer beendet den Worker nach einer Zeitgrenze.
 */
const MAX_PAGES = 1500
const MAX_CHARS = 8_000_000

const normalize = (s: string) =>
  s
    .replace(/(\p{L})[-­]\n(\p{Ll})/gu, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()

const lib = await import('pdfjs-dist/legacy/build/pdf.mjs')
const task = lib.getDocument({ data: new Uint8Array(workerData.bytes as ArrayBuffer), disableFontFace: true, useSystemFonts: false, verbosity: 0 })
try {
  const doc = await task.promise
  const pages: string[] = []
  let chars = 0
  for (let i = 1; i <= Math.min(doc.numPages, MAX_PAGES) && chars < MAX_CHARS; i++) {
    const tc = await (await doc.getPage(i)).getTextContent()
    let s = ''
    for (const it of tc.items as { str?: string; hasEOL?: boolean }[]) if (typeof it.str === 'string') s += it.str + (it.hasEOL ? '\n' : '')
    const text = normalize(s).slice(0, MAX_CHARS - chars)
    chars += text.length
    pages.push(text)
  }
  let title = ''
  let author = ''
  try {
    const info = (await doc.getMetadata()).info as Record<string, unknown>
    title = typeof info?.Title === 'string' ? info.Title.trim().slice(0, 500) : ''
    author = typeof info?.Author === 'string' ? info.Author.trim().slice(0, 1000) : ''
  } catch {
    /* optional */
  }
  parentPort!.postMessage({ ok: true, pages, title, author, totalPages: doc.numPages })
} catch (e) {
  parentPort!.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) })
} finally {
  await task.destroy()
}
