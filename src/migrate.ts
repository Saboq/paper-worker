import Dexie from 'dexie'
import { db, normalizePaper, type Annotation, type PageText, type Paper, type PaperLink, type Project } from './db'

/**
 * Übernahme aus der früheren Browser-Version (IndexedDB "paper-worker") auf den Server.
 * Die alten Browser-Daten bleiben unverändert erhalten – nichts wird gelöscht.
 */
const DONE_KEY = 'pw-migrated-to-server'

export async function findBrowserData(): Promise<{ papers: number; annotations: number } | null> {
  if (localStorage.getItem(DONE_KEY)) return null
  const dbs = (await indexedDB.databases?.()) ?? []
  if (!dbs.some((d) => d.name === 'paper-worker')) return null
  const old = new Dexie('paper-worker')
  try {
    await old.open() // dynamisch: vorhandenes Schema übernehmen
    const tables = old.tables.map((t) => t.name)
    if (!tables.includes('papers')) return null
    const papers = await old.table('papers').count()
    const annotations = tables.includes('annotations') ? await old.table('annotations').count() : 0
    return papers ? { papers, annotations } : null
  } catch {
    return null
  } finally {
    old.close()
  }
}

export async function migrateBrowserData(onStep: (msg: string) => void) {
  const old = new Dexie('paper-worker')
  await old.open()
  const has = (t: string) => old.tables.some((x) => x.name === t)
  const read = async <T,>(t: string) => (has(t) ? ((await old.table(t).toArray()) as T[]) : [])
  try {
    const projects = await read<Project>('projects')
    const papers = (await read<Paper>('papers')).map(normalizePaper)
    const annotations = await read<Annotation>('annotations')
    const links = await read<PaperLink>('links')
    const texts = await read<PageText>('texts')
    onStep(`Übertrage ${projects.length} Projekte und ${papers.length} Papers…`)
    await db.projects.bulkPut(projects)
    await db.papers.bulkPut(papers)
    let i = 0
    for (const p of papers) {
      const f = (await old.table('files').get(p.id)) as { data: ArrayBuffer } | undefined
      if (f) await db.files.put({ id: p.id, data: f.data })
      onStep(`PDF ${++i}/${papers.length} übertragen…`)
    }
    onStep(`Übertrage ${annotations.length} Markierungen & Notizen…`)
    await db.annotations.bulkPut(annotations)
    await db.links.bulkPut(links)
    await db.texts.bulkPut(texts)
    localStorage.setItem(DONE_KEY, String(Date.now()))
    return { papers: papers.length, annotations: annotations.length }
  } finally {
    old.close()
  }
}

export const skipMigration = () => localStorage.setItem(DONE_KEY, 'skipped')
