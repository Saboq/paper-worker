import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { INDEXED_FIELDS, TABLES, type Paper, type TableName } from '../src/model.ts'
import { fileNameFor } from './naming.ts'
import { mergeValue } from '../src/merge.ts'
import { t } from '../src/lang.ts'

/**
 * Persistenz: eine SQLite-Datei + ein Ordner mit PDFs – beides unter DATA_DIR (im Container: /data,
 * dort liegt das Volume). Jeder Datensatz wird als JSON-Dokument gespeichert; die Felder, nach denen
 * gefiltert wird (paperId, projectId, …), bekommen eigene Indizes.
 */
export const DATA_DIR = resolve(process.env.DATA_DIR ?? './data')
export const PDF_DIR = join(DATA_DIR, 'pdfs')
mkdirSync(PDF_DIR, { recursive: true })

function openSql() {
  const sql = new DatabaseSync(DB_FILE)
  sql.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS docs (
    tbl  TEXT NOT NULL,
    id   TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (tbl, id)
  );
  -- frühere lokale semantische Suche: Tabellen entfernen (Speicher freigeben)
  DROP TABLE IF EXISTS vectors;
  DROP TABLE IF EXISTS vector_meta;
  CREATE TABLE IF NOT EXISTS files (
    id        TEXT PRIMARY KEY,
    name      TEXT NOT NULL UNIQUE,
    size      INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  -- Git-Verbindungen (mit Token) und Einstellungen: über die generische API nicht erreichbar
  CREATE TABLE IF NOT EXISTS repos (projectId TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`)
  for (const f of INDEXED_FIELDS)
    sql.exec(`CREATE INDEX IF NOT EXISTS ix_${f.toLowerCase()} ON docs (tbl, json_extract(data, '$.${f}'))`)
  return sql
}
export const DB_FILE = join(DATA_DIR, 'paperworker.db')
let sql = openSql()

export const isTable = (t: string): t is TableName => (TABLES as readonly string[]).includes(t)
export const isField = (f: string) => (INDEXED_FIELDS as readonly string[]).includes(f)

/** Änderungs-Events → Server-Sent Events an alle offenen Browser (Live-Update, auch bei KI-Änderungen). */
export const changes = new EventEmitter()
changes.setMaxListeners(200)
const emit = (tbl: string) => changes.emit('change', { tbl, at: Date.now() })

type Doc = Record<string, unknown>
const keyOf = (tbl: TableName, d: Doc) => (tbl === 'texts' ? `${d.paperId}:${d.page}` : String(d.id))
const parse = (rows: unknown[]) => rows.map((r) => JSON.parse((r as { data: string }).data) as Doc)

const mkQ = () => ({
  all: sql.prepare('SELECT data FROM docs WHERE tbl = ?'),
  get: sql.prepare('SELECT data FROM docs WHERE tbl = ? AND id = ?'),
  put: sql.prepare('INSERT INTO docs (tbl, id, data) VALUES (?, ?, ?) ON CONFLICT (tbl, id) DO UPDATE SET data = excluded.data'),
  del: sql.prepare('DELETE FROM docs WHERE tbl = ? AND id = ?'),
})
let q = mkQ()

function tx<T>(fn: () => T): T {
  sql.exec('BEGIN')
  try {
    const r = fn()
    sql.exec('COMMIT')
    return r
  } catch (e) {
    sql.exec('ROLLBACK')
    throw e
  }
}

/** Lesestand: gehört keinem gemeinsamen Text, darf deshalb ohne Vergleich überschrieben werden. */
const READING_STATE = ['status', 'lastPage', 'openedAt', 'zoom']

/** Anfrage passt nicht zu den Daten (unbekannte ID, unzulässige Änderung). */
export class DataError extends Error {
  status = 400
}

/** Git-Verbindung eines Projekts – mit Zugangstoken, deshalb außerhalb der normalen Dokumente (nie an Browser oder MCP). */
export const repoConfig = <T>(projectId: string) => {
  const row = sql.prepare('SELECT data FROM repos WHERE projectId = ?').get(projectId) as { data: string } | undefined
  return row ? (JSON.parse(row.data) as T) : undefined
}
export function setRepoConfig(projectId: string, data: unknown | null) {
  if (data === null) sql.prepare('DELETE FROM repos WHERE projectId = ?').run(projectId)
  else sql.prepare('INSERT INTO repos (projectId, data) VALUES (?, ?) ON CONFLICT (projectId) DO UPDATE SET data = excluded.data').run(projectId, JSON.stringify(data))
}

/** Einstellungen der App, die auch der Server braucht (z. B. die Sprache). */
export const setting = (key: string) => (sql.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value
export function saveSetting(key: string, value: string) {
  if (setting(key) === value) return
  sql.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
  emit('settings') // offene Fenster übernehmen z. B. die Sprache
}

/* ---------------- Daten ---------------- */

export const all = (tbl: TableName) => parse(q.all.all(tbl))
export const get = (tbl: TableName, id: string) => {
  const r = q.get.get(tbl, id) as { data: string } | undefined
  return r ? (JSON.parse(r.data) as Doc) : undefined
}

export function where(tbl: TableName, field: string, values: unknown[]): Doc[] {
  if (!isField(field)) throw new Error(`Feld ${field} ist nicht indiziert`)
  if (!values.length) return []
  const vals = values.filter((v) => v !== null && v !== undefined) as (string | number)[]
  const wantNull = vals.length !== values.length
  const conds = [
    vals.length ? `json_extract(data, '$.${field}') IN (${vals.map(() => '?').join(',')})` : '',
    wantNull ? `json_extract(data, '$.${field}') IS NULL` : '',
  ].filter(Boolean)
  const st = sql.prepare(`SELECT data FROM docs WHERE tbl = ? AND (${conds.join(' OR ')})`)
  return parse(st.all(tbl, ...vals))
}

function writeOne(tbl: TableName, d: Doc) {
  q.put.run(tbl, keyOf(tbl, d), JSON.stringify(d))
  if (tbl === 'papers') syncFileName(d as unknown as Paper)
  return d
}

export function put(tbl: TableName, d: Doc) {
  const next = tx(() => writeOne(tbl, d))
  emit(tbl)
  return next
}

export function bulkPut(tbl: TableName, docs: Doc[]) {
  tx(() => docs.forEach((d) => writeOne(tbl, d)))
  emit(tbl)
}

/** Teil-Update wie Dexie.update(): nur übergebene Felder (oberste Ebene) werden ersetzt. */
export function patch(tbl: TableName, id: string, changesObj: Doc) {
  const cur = get(tbl, id)
  if (!cur) return 0
  const next = { ...cur, ...changesObj }
  if (keyOf(tbl, next) !== keyOf(tbl, cur)) throw new DataError(t('Die ID kann nicht geändert werden', 'The ID cannot be changed'))
  tx(() => writeOne(tbl, next))
  emit(tbl)
  return 1
}

/** Gleichzeitig dieselbe Stelle geändert: nichts gespeichert, die App zeigt beide Fassungen. */
export class ConflictError extends Error {
  status = 409
  current: Doc
  conflicts: string[]
  constructor(current: Doc, conflicts: string[]) {
    super(t('Dieselbe Stelle wurde inzwischen anders geändert.', 'The same passage has been changed in the meantime.'))
    this.current = current
    this.conflicts = conflicts
  }
}

/**
 * Speichern vom bekannten Stand aus: base enthält für jedes geänderte Feld den Wert, von dem aus
 * geschrieben wurde. Was andere inzwischen an anderen Stellen geändert haben, bleibt erhalten.
 * Gibt die tatsächlich gespeicherten Werte zurück, wenn sie von der eigenen Fassung abweichen.
 */
export function patchFrom(tbl: TableName, id: string, changes: Doc, base: Doc) {
  const cur = get(tbl, id)
  if (!cur) return { updated: 0, merged: {} }
  const next: Doc = { ...changes }
  const merged: Doc = {}
  const conflicts: string[] = []
  for (const k of Object.keys(changes)) {
    if (!(k in base) || READING_STATE.includes(k)) continue
    const r = mergeValue(base[k], changes[k], cur[k], k)
    conflicts.push(...r.conflicts)
    next[k] = r.value
    if (JSON.stringify(r.value) !== JSON.stringify(changes[k])) merged[k] = r.value
  }
  if (conflicts.length) throw new ConflictError(Object.fromEntries(Object.keys(changes).map((k) => [k, cur[k]])), conflicts)
  return { updated: patch(tbl, id, next), merged }
}

function remove(tbl: TableName, docs: Doc[]) {
  tx(() =>
    docs.forEach((d) => {
      q.del.run(tbl, keyOf(tbl, d))
      if (tbl === 'projects') setRepoConfig(String(d.id), null)
    }),
  )
  if (tbl === 'papers') docs.forEach((d) => deleteFile(String(d.id)))
  emit(tbl)
  return docs.length
}

export function del(tbl: TableName, id: string) {
  const d = get(tbl, id)
  if (d) remove(tbl, [d])
}

export const delWhere = (tbl: TableName, field: string, values: unknown[]) => remove(tbl, where(tbl, field, values))

export const delIds = (tbl: TableName, ids: string[]) => remove(tbl, ids.map((id) => get(tbl, id)).filter((d): d is Doc => !!d))

/** Paper mit allem, was daran hängt: Notizen, Text, Bezüge, Lesezeit, Grafiken, Lernfragen und die PDF-Datei. */
export function deletePaper(id: string) {
  for (const tbl of ['annotations', 'texts', 'reading', 'cards', 'diagrams'] as const) delWhere(tbl, 'paperId', [id])
  delWhere('links', 'from', [id])
  delWhere('links', 'to', [id])
  del('references', id)
  del('papers', id)
}

/* ---------------- PDF-Dateien mit lesbaren Namen ---------------- */

interface FileRow {
  id: string
  name: string
  size: number
  updatedAt: number
}
const mkF = () => ({
  get: sql.prepare('SELECT * FROM files WHERE id = ?'),
  byName: sql.prepare('SELECT id FROM files WHERE name = ?'),
  all: sql.prepare('SELECT * FROM files ORDER BY name'),
  put: sql.prepare(
    'INSERT INTO files (id, name, size, updatedAt) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, size = excluded.size, updatedAt = excluded.updatedAt',
  ),
  del: sql.prepare('DELETE FROM files WHERE id = ?'),
})
let f = mkF()

export const fileInfo = (id: string) => f.get.get(id) as FileRow | undefined
export const listFiles = () => f.all.all() as unknown as FileRow[]
export const filePath = (name: string) => join(PDF_DIR, name)

/** Freier Dateiname: bei Kollision mit einem anderen Paper " (2)", " (3)" … anhängen. */
function uniqueName(id: string, wanted: string) {
  let name = wanted
  for (let i = 2; ; i++) {
    const owner = f.byName.get(name) as { id: string } | undefined
    if (!owner || owner.id === id) return name
    name = wanted.replace(/\.pdf$/, ` (${i}).pdf`)
  }
}

export function saveFile(id: string, bytes: Buffer) {
  const paper = get('papers', id) as unknown as Paper | undefined
  const old = fileInfo(id)
  const name = uniqueName(id, paper ? fileNameFor(paper) : `${id}.pdf`)
  const tmp = join(PDF_DIR, `.${id}.tmp`)
  writeFileSync(tmp, bytes)
  renameSync(tmp, filePath(name)) // atomar: nie halb geschriebene PDFs
  if (old && old.name !== name) rmSync(filePath(old.name), { force: true })
  f.put.run(id, name, bytes.length, Date.now())
  emit('files')
}

export const readFile = (id: string) => {
  const info = fileInfo(id)
  return info && existsSync(filePath(info.name)) ? { info, bytes: readFileSync(filePath(info.name)) } : undefined
}

export function deleteFile(id: string) {
  const info = fileInfo(id)
  if (info) rmSync(filePath(info.name), { force: true })
  f.del.run(id)
}

/** Nach Änderung von Titel/Autor:innen/Jahr wird die PDF-Datei automatisch umbenannt. */
function syncFileName(p: Paper) {
  const info = fileInfo(p.id)
  if (!info) return
  const name = uniqueName(p.id, fileNameFor(p))
  if (name === info.name) return
  if (existsSync(filePath(info.name))) renameSync(filePath(info.name), filePath(name))
  f.put.run(p.id, name, info.size, Date.now())
}

export function stats() {
  const n = (t: TableName) => (sql.prepare('SELECT COUNT(*) AS n FROM docs WHERE tbl = ?').get(t) as { n: number }).n
  const bytes = listFiles().reduce((s, x) => s + x.size, 0)
  let dbBytes = 0
  try {
    dbBytes = statSync(join(DATA_DIR, 'paperworker.db')).size
  } catch {
    /* noch nicht angelegt */
  }
  return { papers: n('papers'), annotations: n('annotations'), projects: n('projects'), pdfBytes: bytes, dbBytes }
}

export const close = () => sql.close()

/** Konsistente Kopie der Datenbank (für Backups) – funktioniert auch im laufenden Betrieb. */
export const snapshotTo = (file: string) => sql.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`)

/** Datenbank neu öffnen, nachdem die Datei ersetzt wurde (Wiederherstellung). */
export function reopen(replace?: () => void) {
  sql.close()
  try {
    replace?.()
  } finally {
    sql = openSql()
    q = mkQ()
    f = mkF()
    changes.emit('change', { tbl: '*', at: Date.now() })
  }
}
