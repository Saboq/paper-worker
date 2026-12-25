import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { uid, type Project } from '../src/model.ts'
import { ingestPdf } from './ingest.ts'
import * as store from './store.ts'
import { t } from '../src/lang.ts'

/**
 * Eingangsordner: PDFs, die hier landen, werden automatisch importiert.
 *  /inbox/irgendwas.pdf                 → ohne Projekt
 *  /inbox/<Projektname>/irgendwas.pdf   → in dieses Projekt (wird bei Bedarf angelegt)
 * Danach wird die Datei nach /inbox/_importiert/<Datum>/ verschoben. Duplikate (gleicher Inhalt) werden erkannt.
 * Text, Metadaten (arXiv/DOI) und lesbarer Dateiname werden direkt auf dem Server ermittelt.
 */
export const INBOX_DIR = resolve(process.env.INBOX_DIR ?? join(store.DATA_DIR, 'inbox'))
const DONE = '_importiert'
mkdirSync(INBOX_DIR, { recursive: true })

const sizes = new Map<string, number>() // Datei muss zwei Durchläufe lang gleich groß sein (fertig kopiert)
const hashOf = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function knownHashes() {
  const set = new Set<string>()
  for (const p of store.all('papers')) if (typeof p.sha256 === 'string') set.add(p.sha256)
  return set
}

function projectByName(name: string): string {
  const existing = (store.all('projects') as unknown as Project[]).find((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase())
  if (existing) return existing.id
  const now = Date.now()
  const p: Project = { id: uid(), name: name.trim(), description: t('Automatisch aus dem Eingangsordner angelegt', 'Created automatically from the inbox folder'), deadline: '', notebook: '', createdAt: now, updatedAt: now }
  store.put('projects', p as unknown as Record<string, unknown>)
  return p.id
}

function moveDone(file: string, name: string) {
  const dir = join(INBOX_DIR, DONE, new Date().toLocaleDateString('sv-SE'))
  mkdirSync(dir, { recursive: true })
  let target = join(dir, name)
  for (let i = 2; existsSync(target); i++) target = join(dir, name.replace(/\.pdf$/i, ` (${i}).pdf`))
  renameSync(file, target)
}

const queue: { bytes: Buffer; name: string; projectId: string | null }[] = []
let working = false
async function drain() {
  if (working) return
  working = true
  try {
    while (queue.length) {
      const job = queue.shift()!
      try {
        const r = await ingestPdf(job.bytes, { fileName: job.name, projectId: job.projectId })
        console.log(`Eingangsordner: „${job.name}“ → „${r.paper.title}“${r.duplicate ? ' (schon vorhanden)' : ''}`)
      } catch (e) {
        console.error(`Eingangsordner: „${job.name}“ fehlgeschlagen:`, e instanceof Error ? e.message : e)
      }
    }
  } finally {
    working = false
  }
}

export function scanInbox(): number {
  let imported = 0
  const hashes = knownHashes()
  const candidates: { file: string; name: string; project: string | null }[] = []
  for (const e of readdirSync(INBOX_DIR, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === DONE) continue
    if (e.isFile() && /\.pdf$/i.test(e.name)) candidates.push({ file: join(INBOX_DIR, e.name), name: e.name, project: null })
    if (e.isDirectory())
      for (const f of readdirSync(join(INBOX_DIR, e.name)))
        if (/\.pdf$/i.test(f) && !f.startsWith('.')) candidates.push({ file: join(INBOX_DIR, e.name, f), name: f, project: e.name })
  }
  for (const c of candidates) {
    const size = statSync(c.file).size
    if (sizes.get(c.file) !== size) {
      sizes.set(c.file, size) // noch beim Kopieren? → nächste Runde
      continue
    }
    sizes.delete(c.file)
    const bytes = readFileSync(c.file)
    if (bytes.subarray(0, 5).toString() !== '%PDF-') continue
    const sha = hashOf(bytes)
    if (hashes.has(sha)) {
      moveDone(c.file, c.name) // schon vorhanden
      continue
    }
    queue.push({ bytes, name: c.name, projectId: c.project ? projectByName(c.project) : null })
    hashes.add(sha)
    moveDone(c.file, c.name)
    imported++
  }
  return imported
}

export function watchInbox() {
  const tick = () => {
    try {
      if (scanInbox()) drain()
    } catch (e) {
      console.error('Eingangsordner:', e)
    }
  }
  setInterval(tick, 5000).unref()
  tick()
}
