import { copyFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as store from './store.ts'
import { t } from '../src/lang.ts'

/**
 * Automatische Backups:
 *  - täglich (beim Start, falls das letzte älter als 24 h ist, danach stündliche Prüfung)
 *  - Inhalt: konsistenter DB-Schnappschuss (VACUUM INTO), PDFs (Hardlinks → kein Zusatzplatz im selben Volume),
 *    LaTeX-Projekte
 *  - Aufbewahrung: die neuesten BACKUP_KEEP (Standard 14)
 *  - BACKUP_DIR kann auf ein anderes Laufwerk / einen Cloud-Ordner zeigen (dann echte Kopien)
 *  - Wiederherstellung im laufenden Betrieb; vorher wird automatisch der aktuelle Stand gesichert
 */
export const BACKUP_DIR = resolve(process.env.BACKUP_DIR ?? join(store.DATA_DIR, 'backups'))
const KEEP = Math.max(1, Number(process.env.BACKUP_KEEP ?? 14))
const INTERVAL_H = Number(process.env.BACKUP_INTERVAL_HOURS ?? 24)
const LATEX_DIR = join(store.DATA_DIR, 'latex')
mkdirSync(BACKUP_DIR, { recursive: true })

export interface BackupInfo {
  name: string
  createdAt: number
  reason: string
  papers: number
  annotations: number
  projects: number
  pdfs: number
  bytes: number
}

const stamp = (d = new Date()) => d.toLocaleString('sv-SE').replace(/:/g, '-').replace(' ', '_') // lokale Zeit: 2026-11-29_00-37-23

function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0
  let n = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? dirSize(join(dir, e.name)) : statSync(join(dir, e.name)).size
  return n
}

/** PDFs per Hardlink sichern (gleiches Dateisystem), sonst kopieren. */
function linkOrCopy(from: string, to: string) {
  try {
    linkSync(from, to)
  } catch {
    copyFileSync(from, to)
  }
}

let running = false

export function createBackup(reason = 'automatisch'): BackupInfo {
  if (running) throw new Error(t('Es läuft bereits ein Backup', 'A backup is already running'))
  running = true
  try {
    const name = `${stamp()}${reason === 'automatisch' ? '' : '_' + reason.replace(/[^\w-]+/g, '-')}`
    const dir = join(BACKUP_DIR, name)
    const tmp = dir + '.unfertig'
    rmSync(tmp, { recursive: true, force: true })
    mkdirSync(join(tmp, 'pdfs'), { recursive: true })
    store.snapshotTo(join(tmp, 'paperworker.db'))
    let pdfs = 0
    for (const file of readdirSync(store.PDF_DIR)) {
      if (file.startsWith('.') || !file.endsWith('.pdf')) continue
      linkOrCopy(join(store.PDF_DIR, file), join(tmp, 'pdfs', file))
      pdfs++
    }
    if (existsSync(LATEX_DIR)) cpSync(LATEX_DIR, join(tmp, 'latex'), { recursive: true })
    const s = store.stats()
    const info: BackupInfo = {
      name,
      createdAt: Date.now(),
      reason,
      papers: s.papers,
      annotations: s.annotations,
      projects: s.projects,
      pdfs,
      bytes: dirSize(tmp),
    }
    writeFileSync(join(tmp, 'backup.json'), JSON.stringify(info, null, 2))
    // erst ganz am Ende umbenennen → unvollständige Backups sind nie sichtbar.
    // tmp liegt im selben Ordner → rename ist atomar und erhält die Hardlinks
    renameSync(tmp, dir)
    rotate()
    store.changes.emit('change', { tbl: 'backups', at: Date.now() })
    return info
  } finally {
    running = false
  }
}

export function listBackups(): BackupInfo[] {
  if (!existsSync(BACKUP_DIR)) return []
  return readdirSync(BACKUP_DIR)
    .filter((n) => !n.endsWith('.unfertig') && existsSync(join(BACKUP_DIR, n, 'backup.json')))
    .map((n) => JSON.parse(readFileSync(join(BACKUP_DIR, n, 'backup.json'), 'utf8')) as BackupInfo)
    .sort((a, b) => b.createdAt - a.createdAt)
}

function rotate() {
  for (const b of listBackups().slice(KEEP)) rmSync(join(BACKUP_DIR, b.name), { recursive: true, force: true })
}

const safeName = (name: string) => {
  if (!/^[\w.-]+$/.test(name) || !existsSync(join(BACKUP_DIR, name, 'backup.json'))) throw new Error(t('Backup nicht gefunden', 'Backup not found'))
  return join(BACKUP_DIR, name)
}

/** Stand eines Backups wiederherstellen. Der aktuelle Stand wird vorher gesichert. */
export function restoreBackup(name: string): BackupInfo {
  const dir = safeName(name)
  const safety = createBackup('vor-wiederherstellung')
  store.reopen(() => {
    for (const ext of ['', '-wal', '-shm']) rmSync(store.DB_FILE + ext, { force: true })
    copyFileSync(join(dir, 'paperworker.db'), store.DB_FILE)
    rmSync(store.PDF_DIR, { recursive: true, force: true })
    mkdirSync(store.PDF_DIR, { recursive: true })
    for (const file of readdirSync(join(dir, 'pdfs'))) linkOrCopy(join(dir, 'pdfs', file), join(store.PDF_DIR, file))
    rmSync(LATEX_DIR, { recursive: true, force: true })
    if (existsSync(join(dir, 'latex'))) cpSync(join(dir, 'latex'), LATEX_DIR, { recursive: true })
  })
  return safety
}

export function deleteBackup(name: string) {
  rmSync(safeName(name), { recursive: true, force: true })
  store.changes.emit('change', { tbl: 'backups', at: Date.now() })
}

/** Zeitplan: beim Start und dann stündlich prüfen, ob ein Backup fällig ist. */
export function scheduleBackups() {
  if (INTERVAL_H <= 0) return
  const check = () => {
    const last = listBackups().find((b) => b.reason === 'automatisch')
    const due = !last || Date.now() - last.createdAt > INTERVAL_H * 3600_000 - 60_000
    if (due && store.stats().papers > 0) {
      try {
        const b = createBackup()
        console.log(`Backup erstellt: ${b.name} (${b.papers} Papers, ${(b.bytes / 1048576).toFixed(1)} MB)`)
      } catch (e) {
        console.error('Backup fehlgeschlagen:', e)
      }
    }
  }
  setTimeout(check, 10_000) // kurz nach dem Start
  setInterval(check, 3600_000).unref()
}
