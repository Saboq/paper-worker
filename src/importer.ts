import { looksLikeIdTitle, parseSourceId } from './cite'
import { db, emptyBrief, emptySource, normalizePaper, uid, type Paper } from './db'
import { lookupMeta } from './meta'
import { readMeta } from './pdf'
import { indexPaper } from './textindex'

/**
 * Ein PDF importieren:
 *  1. Paper anlegen (Titel/Autor:innen aus den PDF-Metadaten oder dem Dateinamen)
 *  2. PDF hochladen – der Server benennt die Datei lesbar: "Vaswani et al. (2017) - Attention Is All You Need.pdf"
 *  3. Volltext indexieren (+ DOI/arXiv-ID im Text finden)
 *  4. Wurde eine DOI/arXiv-ID gefunden (im Text oder im Dateinamen wie "1706.03762v2.pdf"),
 *     werden die echten Metadaten automatisch geholt – die Datei wird dabei umbenannt.
 */
export async function importPdf(
  data: ArrayBuffer,
  fileName: string,
  projectId: string | null,
  extra: Partial<Paper> = {},
): Promise<Paper> {
  const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('')
  const dup = (await db.papers.toArray()).find((p) => p.sha256 === sha256)
  if (dup) return dup // genau dieses PDF ist schon in der Bibliothek
  const meta = await readMeta(data)
  const now = Date.now()
  const base = fileName.replace(/\.pdf$/i, '')
  const pdfTitle = meta.title.length > 3 && !/^(untitled|microsoft word|document)/i.test(meta.title) ? meta.title : ''
  const paper: Paper = {
    id: uid(),
    projectId,
    title: pdfTitle || base.replace(/[_]+/g, ' '),
    authors: /anonymous/i.test(meta.authors) ? '' : meta.authors,
    year: '',
    fileName,
    addedAt: now,
    openedAt: now,
    pageCount: meta.pageCount,
    lastPage: 1,
    zoom: 0,
    status: 'neu',
    tags: [],
    brief: emptyBrief(),
    source: emptySource(),
    indexed: false,
    detectedId: '',
    sha256,
    ...extra,
  }
  await db.papers.put(paper)
  await db.files.put({ id: paper.id, data })
  await indexPaper(paper, data).catch((e) => console.warn('Indexierung fehlgeschlagen', e))
  const fresh = (await db.papers.get(paper.id)) ?? paper
  await enrich(normalizePaper(fresh)).catch((e) => console.warn('Metadaten konnten nicht geholt werden', e))
  return fresh
}

/** ID aus Dateinamen ("1706.03762v2.pdf", "arXiv_1706.03762.pdf") oder dem im Text gefundenen Vorschlag. */
export function idCandidate(p: Paper): string {
  if (p.source.doi) return p.source.doi
  if (p.source.arxiv) return 'arXiv:' + p.source.arxiv
  const fromName = parseSourceId(p.fileName.replace(/\.pdf$/i, '').replace(/^arxiv[_-]?/i, ''))
  if (fromName && (fromName.kind === 'arxiv' || /^10\./.test(fromName.id))) return fromName.kind === 'arxiv' ? 'arXiv:' + fromName.id : fromName.id
  return p.detectedId.replace(/^doi:/, '').replace(/^arxiv:/, 'arXiv:')
}

/** Metadaten automatisch holen, wenn eine ID bekannt ist und die Angaben noch nicht aus einem Katalog stammen. */
export async function enrich(p: Paper): Promise<boolean> {
  if (p.source.doi || p.source.arxiv) return false // bereits angereichert
  const id = idCandidate(p)
  if (!id) return false
  const m = await lookupMeta(id)
  await db.papers.update(p.id, {
    title: m.title || p.title,
    authors: m.authors || p.authors,
    year: m.year || p.year,
    source: { ...p.source, ...Object.fromEntries(Object.entries(m.source).filter(([, v]) => v)) },
  })
  return true
}

/**
 * Nachlauf für vorhandene Papers (z.B. aus der Browser-Version übernommen): Jedes Paper mit
 * erkennbarer arXiv-ID/DOI, das noch keine Katalogdaten hat, wird einmal angereichert –
 * Zahlen-Titel wie "1810.04805v3" und "Anonymous Submission" verschwinden so automatisch.
 */
export async function enrichIdTitles() {
  const tried = new Set<string>(JSON.parse(localStorage.getItem('pw-enrich-tried') ?? '[]'))
  const todo = (await db.papers.toArray())
    .map(normalizePaper)
    .filter((p) => !p.source.doi && !p.source.arxiv && !tried.has(p.id) && (idCandidate(p) || looksLikeIdTitle(p.title)))
  let n = 0
  for (const p of todo) {
    if (await enrich(p).catch(() => false)) n++
    tried.add(p.id) // nicht bei jedem Start erneut versuchen (z.B. wenn offline oder nicht gefunden)
  }
  localStorage.setItem('pw-enrich-tried', JSON.stringify([...tried]))
  return n
}
