import { db, normalizePaper, type Annotation, type Paper, type PaperLink, type Project } from './db'

/**
 * Vollständiges Backup inkl. PDFs als eine JSON-Datei.
 * Browser-Speicher kann verloren gehen (Cache löschen, anderer Rechner) –
 * mit dieser Datei lässt sich alles wiederherstellen.
 */
interface BackupFile {
  format: 'paper-worker-backup'
  version: 1 | 2
  exportedAt: string
  projects: Project[]
  papers: Paper[]
  annotations: Annotation[]
  links?: PaperLink[]
  files: { id: string; base64: string }[]
}

const toBase64 = (buf: ArrayBuffer) =>
  new Promise<string>((res, rej) => {
    const r = new FileReader()
    r.onload = () => res(String(r.result).split(',')[1] ?? '')
    r.onerror = () => rej(r.error)
    r.readAsDataURL(new Blob([buf]))
  })

const fromBase64 = async (b64: string) => (await fetch('data:application/octet-stream;base64,' + b64)).arrayBuffer()

export async function createBackup(): Promise<Blob> {
  const [projects, papers, annotations, links, files] = await Promise.all([
    db.projects.toArray(),
    db.papers.toArray(),
    db.annotations.toArray(),
    db.links.toArray(),
    db.files.toArray(),
  ])
  const data: BackupFile = {
    format: 'paper-worker-backup',
    version: 2,
    exportedAt: new Date().toISOString(),
    projects,
    papers,
    annotations,
    links,
    files: await Promise.all(files.map(async (f) => ({ id: f.id, base64: await toBase64(f.data) }))),
  }
  localStorage.setItem('pw-last-backup', String(Date.now()))
  return new Blob([JSON.stringify(data)], { type: 'application/json' })
}

/** Spielt ein Backup ein. Vorhandene Einträge mit gleicher ID werden überschrieben, andere bleiben. */
export async function restoreBackup(file: File): Promise<{ papers: number; annotations: number }> {
  const data = JSON.parse(await file.text()) as BackupFile
  if (data.format !== 'paper-worker-backup') throw new Error('Das ist keine Paper-Worker-Backup-Datei.')
  const files = await Promise.all(data.files.map(async (f) => ({ id: f.id, data: await fromBase64(f.base64) })))
  await db.transaction('rw', [db.projects, db.papers, db.annotations, db.links, db.files, db.texts], async () => {
    await db.projects.bulkPut(data.projects ?? [])
    // Volltext steckt nicht im Backup → nach dem Einspielen neu indexieren
    await db.papers.bulkPut(data.papers.map((p) => ({ ...normalizePaper(p), indexed: false })))
    await db.annotations.bulkPut(data.annotations)
    await db.links.bulkPut(data.links ?? [])
    await db.files.bulkPut(files)
  })
  return { papers: data.papers.length, annotations: data.annotations.length }
}

export const lastBackup = () => Number(localStorage.getItem('pw-last-backup') ?? 0)
