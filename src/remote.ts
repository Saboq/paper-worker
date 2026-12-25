import { parseSourceId } from './cite'
import { db, emptyBrief, emptySource, uid, type Paper } from './db'
import { importPdf } from './importer'
import { lookupMeta } from './meta'

/** Ergebnis der Open-Access-Suche (Server: Semantic Scholar / arXiv / Unpaywall). */
export interface OAResult {
  s2Id: string
  title: string
  authors: string
  year: string
  venue: string
  doi: string
  arxiv: string
  citationCount: number | null
  pdfUrl: string
  pdfSource: string
}

const post = async <T,>(path: string, body: unknown): Promise<T> => {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `Fehler ${r.status}`)
  return r.json()
}

export const findOA = (q: { doi?: string; arxiv?: string; title?: string }) => post<OAResult | null>('/api/openaccess/find', q)
export const citationsOf = (q: { doi?: string; arxiv?: string; title?: string }) => post<{ paper: OAResult | null; citing: OAResult[] }>('/api/openaccess/citations', q)

/** arXiv-Abstract-Seiten auf das PDF umbiegen, sonst URL unverändert. */
export function pdfUrlFor(url: string) {
  const ax = /arxiv\.org\/(?:abs|pdf)\/([^?#]+?)(?:\.pdf)?(?:[?#]|$)/.exec(url)
  if (ax) return `https://arxiv.org/pdf/${ax[1]}`
  const acl = /aclanthology\.org\/([\w.-]+?)\/?$/.exec(url)
  if (acl && !url.endsWith('.pdf')) return `https://aclanthology.org/${acl[1]}.pdf`
  const or = /openreview\.net\/forum\?id=([\w-]+)/.exec(url)
  if (or) return `https://openreview.net/pdf?id=${or[1]}`
  return url
}

/** PDF über den Server holen (umgeht CORS, SSRF-geschützt). */
export async function fetchRemotePdf(url: string): Promise<ArrayBuffer> {
  const r = await fetch('/api/fetch-pdf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: pdfUrlFor(url) }) })
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `Download fehlgeschlagen (${r.status})`)
  return r.arrayBuffer()
}

const metaFrom = (oa: OAResult): Partial<Paper> => ({
  title: oa.title,
  authors: oa.authors,
  year: oa.year,
  citationCount: oa.citationCount ?? undefined,
  citationCountAt: oa.citationCount !== null ? Date.now() : undefined,
  source: { ...emptySource(), doi: oa.doi, arxiv: oa.arxiv, venue: oa.venue, entryType: oa.arxiv && !oa.venue ? 'misc' : 'article', url: oa.arxiv ? `https://arxiv.org/abs/${oa.arxiv}` : oa.doi ? `https://doi.org/${oa.doi}` : '' },
})

/** Paper nur mit Literaturangaben anlegen (PDF kann später nachgereicht werden). */
export async function createMetadataOnly(meta: Partial<Paper>, projectId: string | null) {
  const now = Date.now()
  const p: Paper = {
    id: uid(),
    projectId,
    title: meta.title || 'Unbenannt',
    authors: meta.authors ?? '',
    year: meta.year ?? '',
    fileName: '',
    addedAt: now,
    openedAt: now,
    pageCount: 0,
    lastPage: 1,
    zoom: 0,
    status: 'neu',
    tags: [],
    brief: emptyBrief(),
    source: { ...emptySource(), ...(meta.source ?? {}) },
    indexed: true,
    detectedId: '',
    citationCount: meta.citationCount,
    citationCountAt: meta.citationCountAt,
  }
  await db.papers.put(p)
  return p
}

/** Open-Access-Treffer importieren: mit PDF, wenn frei verfügbar – sonst nur Literaturangaben. */
export async function importOA(oa: OAResult, projectId: string | null): Promise<{ paper: Paper; withPdf: boolean }> {
  if (oa.pdfUrl) {
    try {
      const bytes = await fetchRemotePdf(oa.pdfUrl)
      return { paper: await importPdf(bytes, `${oa.title || 'paper'}.pdf`, projectId, metaFrom(oa)), withPdf: true }
    } catch {
      /* PDF nicht erreichbar → nur Metadaten */
    }
  }
  return { paper: await createMetadataOnly(metaFrom(oa), projectId), withPdf: false }
}

/** Browser-Import: URL (PDF oder Artikelseite) + optional DOI/Titel. */
export async function importFromWeb(p: { url?: string; doi?: string; title?: string }, projectId: string | null) {
  const id = parseSourceId(p.url ?? '') ?? (p.doi ? parseSourceId(p.doi) : null)
  // 1. direkt das PDF
  if (p.url) {
    try {
      const bytes = await fetchRemotePdf(p.url)
      const name = decodeURIComponent(new URL(pdfUrlFor(p.url)).pathname.split('/').pop() || 'paper').replace(/\.pdf$/i, '') + '.pdf'
      const extra: Partial<Paper> = p.doi ? { source: { ...emptySource(), doi: p.doi } } : {}
      return { paper: await importPdf(bytes, name, projectId, extra), withPdf: true }
    } catch {
      /* z.B. Bezahlschranke → weiter mit Open Access */
    }
  }
  // 2. frei verfügbare Version suchen
  const oa = await findOA({ doi: p.doi || (id?.kind === 'doi' ? id.id : undefined), arxiv: id?.kind === 'arxiv' ? id.id : undefined, title: p.title }).catch(() => null)
  if (oa) return importOA(oa, projectId)
  // 3. nur Literaturangaben
  if (p.doi) {
    const m = await lookupMeta(p.doi)
    return { paper: await createMetadataOnly({ title: m.title, authors: m.authors, year: m.year, source: { ...emptySource(), ...m.source } }, projectId), withPdf: false }
  }
  throw new Error('Kein PDF und keine DOI gefunden – bitte das PDF direkt öffnen und erneut klicken.')
}

/** Zitationszahlen der Papers aktualisieren (höchstens einmal pro Woche je Paper). */
export async function refreshCitationCounts(papers: Paper[], onStep?: (n: number) => void) {
  let n = 0
  for (const p of papers) {
    if (p.citationCountAt && Date.now() - p.citationCountAt < 7 * 864e5) continue
    const oa = await findOA({ doi: p.source.doi || undefined, arxiv: p.source.arxiv || undefined, title: p.title }).catch(() => null)
    if (oa?.citationCount !== null && oa?.citationCount !== undefined) {
      await db.papers.update(p.id, { citationCount: oa.citationCount, citationCountAt: Date.now() })
      onStep?.(++n)
    }
  }
  return n
}
