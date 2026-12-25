import { createHash } from 'node:crypto'
import { t } from '../src/lang.ts'
import { mergeText, mergeValue } from '../src/merge.ts'
import { normalizePaper, type Annotation, type Paper, type PaperLink, type Project } from '../src/model.ts'
import * as store from './store.ts'

/** Gemeinsame Helfer der MCP-Werkzeuge: Nachschlagen, Antworten und das Schreiben vom bekannten Stand aus. */

export const text = (...parts: string[]) => ({ content: parts.map((p) => ({ type: 'text' as const, text: p })) })

export const papers = () => store.all('papers').map((p) => normalizePaper(p as unknown as Paper))
export const paper = (id: string) => {
  const p = store.get('papers', id)
  if (!p) throw new Error(t(`Paper ${id} nicht gefunden. list_papers zeigt alle IDs.`, `Paper ${id} not found. list_papers shows all IDs.`))
  return normalizePaper(p as unknown as Paper)
}
export const project = (id: string) => {
  const p = store.get('projects', id) as unknown as Project | undefined
  if (!p) throw new Error(t(`Projekt ${id} nicht gefunden. list_projects zeigt alle IDs.`, `Project ${id} not found. list_projects shows all IDs.`))
  return p
}
export const linksAll = () => store.all('links') as unknown as PaperLink[]
export const annosOf = (ids: string[]) => (ids.length ? (store.where('annotations', 'paperId', ids) as unknown as Annotation[]) : [])
export const pageRef = (n: number | string) => `${t('S.', 'p.')} ${n}`

/** Eine Angabe zur Bestätigung (Titel, Name) muss zum Ziel passen – sonst passiert nichts. */
export function confirmName(given: string, actual: string) {
  const n = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
  if (n(given) !== n(actual)) throw new Error(t(`Die Bestätigung passt nicht. Erwartet: „${actual}“. Es wurde nichts gelöscht.`, `The confirmation does not match. Expected: "${actual}". Nothing was deleted.`))
}

/* ---------------- Schreiben vom bekannten Stand aus ---------------- */

/**
 * Agenten lesen einen Text und schreiben ihn Minuten später zurück. Dazwischen kann die Nutzer:in in der App
 * weitergeschrieben haben. Jede Lese-Antwort nennt deshalb eine Version; der Server merkt sich den Text dazu
 * und führt beim Schreiben zusammen, was sich an verschiedenen Stellen geändert hat.
 */
const MAX_KNOWN = 500
const known = new Map<string, unknown>()

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v ?? '')).digest('hex').slice(0, 12)

/** Version eines gelesenen Werts – und den Wert als mögliche Ausgangsbasis merken. */
export function versionOf(value: unknown): string {
  const h = hash(value)
  known.delete(h) // ans Ende: zuletzt gelesene Stände bleiben am längsten
  known.set(h, structuredClone(value))
  if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!)
  return h
}

const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === '' || (typeof v === 'object' && Object.values(v).every(isEmpty))
const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 1))

function refuse(reason: string, current: unknown): never {
  throw new Error(
    `${reason} ${t('Es wurde nichts gespeichert. Übernimm den aktuellen Stand in deine Fassung und schreibe noch einmal mit dieser Version.', 'Nothing was saved. Work the current state into your text and write again with this version.')}\n` +
      `version: ${versionOf(current)}\n--- ${t('Aktueller Stand', 'Current state')} ---\n${show(current)}`,
  )
}
const noVersion = () => t('Hier steht schon Text, und es fehlt die Angabe version (aus der letzten Lese-Antwort).', 'There is already text here, and version (from your last read) is missing.')
const unknownVersion = () => t('Der Text wurde inzwischen geändert, und die angegebene version ist nicht mehr bekannt.', 'The text has changed in the meantime, and the given version is no longer known.')
const conflict = () => t('Dieselbe Stelle wurde inzwischen anders geändert.', 'The same passage has been changed in the meantime.')

/** Ganzen Text ersetzen. Gibt zurück, was gespeichert werden soll (ggf. mit fremden Änderungen zusammengeführt). */
export function replaceText(current: string, next: string, version?: string): { value: string; merged: boolean } {
  if (!current.trim() || current === next || version === hash(current)) return { value: next, merged: false }
  if (!version) refuse(noVersion(), current)
  if (!known.has(version)) refuse(unknownVersion(), current)
  const r = mergeText(String(known.get(version) ?? ''), next, current)
  if (!r.ok) refuse(conflict(), current)
  return { value: r.text, merged: r.text !== next }
}

/** Einzelne Felder eines Objekts ersetzen (Steckbrief, Kommentar + Beschriftung). Leere Felder gehen ohne version. */
export function replaceFields<T extends object>(current: T, changes: Partial<T>, version?: string): { value: T; merged: boolean } {
  const next = { ...current, ...changes }
  const touched = (Object.keys(changes) as (keyof T)[]).filter((k) => !isEmpty(current[k]) && current[k] !== changes[k])
  if (!touched.length || version === hash(current)) return { value: next, merged: false }
  if (!version) refuse(noVersion(), current)
  const base = known.get(version)
  if (!base || typeof base !== 'object') refuse(unknownVersion(), current)
  const r = mergeValue(base, { ...base, ...changes }, current)
  if (r.conflicts.length) refuse(conflict(), current)
  return { value: r.value as T, merged: JSON.stringify(r.value) !== JSON.stringify(next) }
}

/** Nicht zusammenführbare Inhalte (Diagramm-XML): nur ersetzen, wenn der gelesene Stand noch gilt. */
export function requireCurrent(current: string | undefined, version?: string) {
  if (!current || version === hash(current)) return
  refuse(version ? unknownVersion() : noVersion(), current)
}

export const mergedNote = (merged: boolean) =>
  merged ? ' ' + t('Inzwischen gemachte Änderungen an anderen Stellen wurden übernommen.', 'Changes made elsewhere in the meantime were kept.') : ''
export const VERSION_HELP = 'version from your last read of this text; required when text already exists. Concurrent edits elsewhere are merged, real conflicts are refused.'

/** Für die Shell sicher in einfache Anführungszeichen setzen. */
export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
