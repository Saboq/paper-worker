import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { t } from '../src/lang.ts'
import type { PageJob, PageResult } from './page-worker.ts'
import * as store from './store.ts'

const LIB_DIR = dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')))
const TIMEOUT_MS = 60_000

/** Seite eines Papers zeichnen und/oder Textstellen darauf finden (eigener Thread mit Zeit- und Speichergrenze). */
export function pageJob(paperId: string, job: Omit<PageJob, 'bytes' | 'libDir'>): Promise<PageResult> {
  const file = store.readFile(paperId)
  if (!file) throw new Error(t('Zu diesem Paper gibt es kein PDF. Mit upload_paper (paperId) nachreichen.', 'This paper has no PDF. Add one with upload_paper (paperId).'))
  const bytes = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer
  return new Promise((ok, fail) => {
    const worker = new Worker(new URL('./page-worker.ts', import.meta.url), {
      workerData: { ...job, bytes, libDir: LIB_DIR } satisfies PageJob,
      transferList: [bytes],
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 768, maxYoungGenerationSizeMb: 64 },
    })
    const stop = (e?: Error) => {
      clearTimeout(timer)
      worker.terminate()
      if (e) fail(e)
    }
    const timer = setTimeout(() => stop(new Error(t('Die Seite ließ sich nicht rechtzeitig zeichnen.', 'The page could not be drawn in time.'))), TIMEOUT_MS)
    worker.once('message', (m: { ok: boolean; result: PageResult; error?: string }) => {
      if (!m.ok) return stop(new Error(`${t('Seite nicht lesbar', 'Page cannot be read')}: ${m.error}`))
      ok(m.result)
      stop()
    })
    worker.once('error', (e: Error) => stop(e))
    worker.once('exit', (code) => code && stop(new Error(t('Die Seite ist zu groß zum Zeichnen.', 'The page is too large to draw.'))))
  })
}
