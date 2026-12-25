/**
 * Datenzugriff im Browser – spricht mit dem Paper-Worker-Server (/api).
 * Die API ist bewusst wie Dexie aufgebaut (get, put, update, where().equals() …),
 * damit die Komponenten unverändert bleiben konnten, als die Daten vom Browser-Speicher
 * auf den Server (SQLite + PDF-Dateien im Docker-Volume) umgezogen sind.
 */
import type { Annotation, Diagram, StudyCard, Draft, PageText, Paper, PaperLink, Project, ReadingDay } from './model'

export * from './model'

/** Dieselbe Stelle wurde inzwischen anders geändert – von einem Agenten oder in einem anderen Tab (siehe src/merge.ts). */
export class SaveConflict extends Error {
  current: Record<string, unknown>
  conflicts: string[]
  constructor(current: Record<string, unknown>, conflicts: string[]) {
    super('Gleichzeitig geändert')
    this.current = current
    this.conflicts = conflicts
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch('/api/' + path, init)
  if (r.status === 404 && (!init?.method || init.method === 'GET')) return undefined as T
  if (!r.ok) {
    const body = await r.json().catch(() => null)
    if (r.status === 409 && body?.current) throw new SaveConflict(body.current, body.conflicts ?? [])
    throw new Error(`Server: ${body?.error ?? `${r.status} ${r.statusText}`}`)
  }
  return r.json() as Promise<T>
}
const send = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})
const enc = encodeURIComponent

type Pred<T> = (x: T) => boolean

class Collection<T> {
  private table: Table<T>
  private load: () => Promise<T[]>
  private preds: Pred<T>[]
  private spec?: { field: string; values: unknown[] }
  constructor(table: Table<T>, load: () => Promise<T[]>, preds: Pred<T>[] = [], spec?: { field: string; values: unknown[] }) {
    this.table = table
    this.load = load
    this.preds = preds
    this.spec = spec
  }
  filter(fn: Pred<T>) {
    return new Collection(this.table, this.load, [...this.preds, fn], this.spec)
  }
  async toArray(): Promise<T[]> {
    const all = await this.load()
    return this.preds.length ? all.filter((x) => this.preds.every((p) => p(x))) : all
  }
  reverse() {
    return { toArray: async () => (await this.toArray()).reverse() }
  }
  async delete(): Promise<number> {
    if (this.spec && !this.preds.length) {
      await api(`${this.table.name}/delete`, send('POST', this.spec))
      return 0
    }
    const items = await this.toArray()
    if (items.length) await api(`${this.table.name}/delete`, send('POST', { ids: items.map(this.table.keyOf) }))
    return items.length
  }
}

class Table<T> {
  name: string
  keyOf: (x: T) => string
  constructor(name: string, keyOf: (x: T) => string = (x) => (x as { id: string }).id) {
    this.name = name
    this.keyOf = keyOf
  }
  get = (id: string) => api<T | undefined>(`${this.name}/${enc(id)}`)
  toArray = () => api<T[]>(this.name)
  where(field: string) {
    return {
      equals: (v: unknown) =>
        new Collection<T>(this, () => api<T[]>(`${this.name}?${field}=${enc(JSON.stringify(v))}`), [], { field, values: [v] }),
      anyOf: (vals: unknown[]) =>
        new Collection<T>(this, () => api<T[]>(`${this.name}?${field}__in=${enc(JSON.stringify(vals))}`), [], { field, values: vals }),
    }
  }
  filter = (fn: Pred<T>) => new Collection<T>(this, this.toArray, [fn])
  orderBy = (field: keyof T & string) =>
    new Collection<T>(this, async () =>
      (await this.toArray()).sort((a, b) => {
        const x = a[field] as unknown as number | string
        const y = b[field] as unknown as number | string
        return x < y ? -1 : x > y ? 1 : 0
      }),
    )
  put = async (d: T) => {
    await api(`${this.name}/${enc(this.keyOf(d))}`, send('PUT', d))
    return this.keyOf(d)
  }
  add = this.put
  update = async (id: string, changes: Partial<T>) => (await api<{ updated: number }>(`${this.name}/${enc(id)}`, send('PATCH', changes))).updated
  /**
   * Speichern vom bekannten Stand aus: Änderungen anderer an anderen Stellen bleiben erhalten.
   * Gibt die zusammengeführten Werte zurück; wirft SaveConflict, wenn dieselbe Stelle verschieden geändert wurde.
   */
  updateFrom = async (id: string, changes: Partial<T>, base: Partial<T>) =>
    (await api<{ updated: number; merged: Partial<T> }>(`${this.name}/${enc(id)}`, send('PATCH', { ...changes, $base: base }))).merged
  delete = async (id: string) => {
    await api(`${this.name}/${enc(id)}`, { method: 'DELETE' })
  }
  bulkPut = async (docs: T[]) => {
    // in Paketen senden (Volltext kann groß sein)
    for (let i = 0; i < docs.length; i += 200) await api(`${this.name}/bulk`, send('POST', docs.slice(i, i + 200)))
  }
}

/** PDFs liegen als Dateien auf dem Server – mit lesbarem Namen, z.B. "Vaswani et al. (2017) - Attention Is All You Need.pdf". */
const files = {
  name: 'files',
  async get(id: string): Promise<{ id: string; data: ArrayBuffer } | undefined> {
    const r = await fetch(`/api/files/${enc(id)}`)
    if (!r.ok) return undefined
    return { id, data: await r.arrayBuffer() }
  },
  async put(f: { id: string; data: ArrayBuffer }) {
    const r = await fetch(`/api/files/${enc(f.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: f.data })
    if (!r.ok) throw new Error(`PDF-Upload fehlgeschlagen: ${(await r.json().catch(() => null))?.error ?? r.status}`)
  },
  async delete(id: string) {
    await fetch(`/api/files/${enc(id)}`, { method: 'DELETE' })
  },
  async bulkPut(list: { id: string; data: ArrayBuffer }[]) {
    for (const f of list) await files.put(f)
  },
  async toArray() {
    const infos = await api<{ id: string }[]>('files')
    const out: { id: string; data: ArrayBuffer }[] = []
    for (const i of infos) {
      const f = await files.get(i.id)
      if (f) out.push(f)
    }
    return out
  },
  info: (id: string) => api<{ id: string; name: string; size: number } | undefined>('files').then((l) => (l as unknown as { id: string; name: string; size: number }[]).find((x) => x.id === id)),
  url: (id: string, download = false) => `/api/files/${enc(id)}${download ? '?download' : ''}`,
}

export const db = {
  projects: new Table<Project>('projects'),
  papers: new Table<Paper>('papers'),
  annotations: new Table<Annotation>('annotations'),
  texts: new Table<PageText>('texts', (t) => `${t.paperId}:${t.page}`),
  links: new Table<PaperLink>('links'),
  reading: new Table<ReadingDay>('reading'),
  drafts: new Table<Draft>('drafts'),
  diagrams: new Table<Diagram>('diagrams'),
  cards: new Table<StudyCard>('cards'),
  files,
  /** Kompatibilität: Transaktionen laufen serverseitig pro Anfrage; hier wird nur die Funktion ausgeführt. */
  transaction: async <R>(...args: unknown[]): Promise<R> => (args[args.length - 1] as () => Promise<R>)(),
}

export interface ServerHealth {
  ok: boolean
  papers: number
  annotations: number
  projects: number
  pdfBytes: number
  dbBytes: number
}
export const serverHealth = () => api<ServerHealth>('health')

export async function deleteProject(id: string, withPapers: boolean) {
  const papers = await db.papers.where('projectId').equals(id).toArray()
  for (const p of papers) {
    if (withPapers) await deletePaper(p.id)
    else await db.papers.update(p.id, { projectId: null })
  }
  await db.diagrams.where('projectId').equals(id).delete()
  await db.drafts.delete(id).catch(() => {})
  await db.projects.delete(id)
}

export async function deletePaper(id: string) {
  await db.annotations.where('paperId').equals(id).delete()
  await db.texts.where('paperId').equals(id).delete()
  await db.links.where('from').equals(id).delete()
  await db.links.where('to').equals(id).delete()
  await db.reading.where('paperId').equals(id).delete()
  await db.diagrams.where('paperId').equals(id).delete()
  await db.cards.where('paperId').equals(id).delete()
  await db.papers.delete(id) // löscht serverseitig auch die PDF-Datei
}
