import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export { pdfjs }
export type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'

/** pdf.js "verbraucht" den Buffer (Transfer an den Worker) – deshalb immer kopieren. */
export function openPdf(data: ArrayBuffer) {
  return pdfjs.getDocument({ data: new Uint8Array(data.slice(0)) })
}

export async function readMeta(data: ArrayBuffer) {
  const task = openPdf(data)
  const doc = await task.promise
  let title = ''
  let authors = ''
  try {
    const meta = await doc.getMetadata()
    const info = meta.info as Record<string, unknown>
    title = typeof info?.Title === 'string' ? info.Title.trim() : ''
    authors = typeof info?.Author === 'string' ? info.Author.trim() : ''
  } catch {
    /* Metadaten sind optional */
  }
  const pageCount = doc.numPages
  await task.destroy()
  return { title, authors, pageCount }
}
