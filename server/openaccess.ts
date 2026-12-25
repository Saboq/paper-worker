import { fetchJson } from './net.ts'

/**
 * Frei verfügbare Volltexte & Zitationsdaten finden:
 *  1. arXiv (immer frei)
 *  2. Semantic Scholar Graph API (openAccessPdf, externalIds.ArXiv, citationCount, "wer zitiert")
 *  3. Unpaywall (nur mit UNPAYWALL_EMAIL – die API verlangt eine Kontakt-Adresse)
 * Optional S2_API_KEY für höhere Limits. Anfragen an Semantic Scholar werden gedrosselt (1/s).
 * Ist Semantic Scholar ausgelastet (429) oder nicht erreichbar, wird automatisch OpenAlex genutzt
 * (freier Katalog, großzügige Limits, kennt ebenfalls freie PDFs und Zitationen).
 */
const S2 = 'https://api.semanticscholar.org/graph/v1'
const FIELDS = 'title,year,authors,externalIds,openAccessPdf,citationCount,venue'
const s2Headers = (): Record<string, string> => (process.env.S2_API_KEY ? { 'x-api-key': process.env.S2_API_KEY } : {})

let last = 0
async function s2<T>(path: string): Promise<T> {
  const wait = last + 1100 - Date.now()
  last = Math.max(Date.now(), last + 1100)
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchJson<T>(S2 + path, s2Headers())
    } catch (e) {
      if ((e as { status?: number }).status === 429 && attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
        continue
      }
      throw e
    }
  }
}

interface S2Paper {
  paperId: string
  title: string
  year?: number
  venue?: string
  citationCount?: number
  authors?: { name: string }[]
  externalIds?: { DOI?: string; ArXiv?: string }
  openAccessPdf?: { url?: string } | null
}

export interface OAResult {
  s2Id: string
  title: string
  authors: string // "Vorname Nachname; …"
  year: string
  venue: string
  doi: string
  arxiv: string
  citationCount: number | null
  pdfUrl: string
  pdfSource: 'arXiv' | 'Semantic Scholar' | 'Unpaywall' | ''
}

const toResult = (p: S2Paper): OAResult => {
  const arxiv = p.externalIds?.ArXiv ?? ''
  return {
    s2Id: p.paperId,
    title: p.title ?? '',
    authors: (p.authors ?? []).map((a) => a.name).join('; '),
    year: p.year ? String(p.year) : '',
    venue: p.venue ?? '',
    doi: p.externalIds?.DOI ?? '',
    arxiv,
    citationCount: p.citationCount ?? null,
    pdfUrl: arxiv ? `https://arxiv.org/pdf/${arxiv}` : (p.openAccessPdf?.url ?? ''),
    pdfSource: arxiv ? 'arXiv' : p.openAccessPdf?.url ? 'Semantic Scholar' : '',
  }
}

export async function lookupS2(q: { doi?: string; arxiv?: string; title?: string; s2Id?: string }): Promise<OAResult | null> {
  let p: S2Paper | null = null
  try {
    if (q.s2Id) p = await s2<S2Paper>(`/paper/${encodeURIComponent(q.s2Id)}?fields=${FIELDS}`)
    else if (q.arxiv) p = await s2<S2Paper>(`/paper/ARXIV:${encodeURIComponent(q.arxiv)}?fields=${FIELDS}`)
    else if (q.doi) p = await s2<S2Paper>(`/paper/DOI:${encodeURIComponent(q.doi)}?fields=${FIELDS}`)
  } catch (e) {
    if ((e as { status?: number }).status !== 404) throw e
  }
  if (!p && q.title && q.title.length > 10) {
    try {
      const r = await s2<{ data: S2Paper[] }>(`/paper/search/match?query=${encodeURIComponent(q.title.slice(0, 300))}&fields=${FIELDS}`)
      p = r.data?.[0] ?? null
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e
    }
  }
  if (!p) return q.arxiv ? { s2Id: '', title: q.title ?? '', authors: '', year: '', venue: '', doi: q.doi ?? '', arxiv: q.arxiv, citationCount: null, pdfUrl: `https://arxiv.org/pdf/${q.arxiv}`, pdfSource: 'arXiv' } : null
  const res = toResult(p)
  if (!res.pdfUrl && res.doi && process.env.UNPAYWALL_EMAIL) {
    try {
      const u = await fetchJson<{ best_oa_location?: { url_for_pdf?: string } }>(`https://api.unpaywall.org/v2/${encodeURIComponent(res.doi)}?email=${encodeURIComponent(process.env.UNPAYWALL_EMAIL)}`)
      if (u.best_oa_location?.url_for_pdf) {
        res.pdfUrl = u.best_oa_location.url_for_pdf
        res.pdfSource = 'Unpaywall'
      }
    } catch {
      /* Unpaywall optional */
    }
  }
  return res
}

/** Neuere Arbeiten, die ein Paper zitieren (für „Wer zitiert das?“). */
export async function citationsOf(q: { doi?: string; arxiv?: string; title?: string }, limit = 40) {
  const base = await lookupS2(q)
  if (!base?.s2Id) return { paper: base, citing: [] as OAResult[] }
  const r = await s2<{ data: { citingPaper: S2Paper }[] }>(`/paper/${base.s2Id}/citations?fields=${FIELDS}&limit=${limit}`)
  const citing = (r.data ?? []).map((d) => toResult(d.citingPaper)).filter((c) => c.title)
  citing.sort((a, b) => (b.citationCount ?? 0) - (a.citationCount ?? 0))
  return { paper: base, citing }
}

/** Literatursuche (Semantic Scholar) – für Agenten, die neue Papers zu einem Thema finden sollen. */
export async function searchLiterature(query: string, limit = 15, yearFrom?: number): Promise<OAResult[]> {
  const year = yearFrom ? `&year=${yearFrom}-` : ''
  const r = await s2<{ data?: S2Paper[] }>(`/paper/search?query=${encodeURIComponent(query.slice(0, 300))}&limit=${Math.min(50, limit)}&fields=${FIELDS}${year}`)
  return (r.data ?? []).map(toResult).filter((x) => x.title)
}

/* ---------------- OpenAlex als Ausweichkatalog ---------------- */

const OA = 'https://api.openalex.org'
interface OAWork {
  id: string
  title?: string
  display_name?: string
  publication_year?: number
  doi?: string | null
  cited_by_count?: number
  authorships?: { author: { display_name: string } }[]
  primary_location?: { source?: { display_name?: string } | null; landing_page_url?: string | null } | null
  best_oa_location?: { pdf_url?: string | null } | null
  locations?: { landing_page_url?: string | null; pdf_url?: string | null }[]
}
const oaParams = () => (process.env.UNPAYWALL_EMAIL ? `&mailto=${encodeURIComponent(process.env.UNPAYWALL_EMAIL)}` : '')

function fromOpenAlex(w: OAWork): OAResult {
  const arxivUrl = w.locations?.map((l) => l.landing_page_url ?? '').find((u) => /arxiv\.org\/abs\//.test(u)) ?? ''
  const arxiv = /arxiv\.org\/abs\/([^v?#]+)/.exec(arxivUrl)?.[1] ?? ''
  const pdf = arxiv ? `https://arxiv.org/pdf/${arxiv}` : (w.best_oa_location?.pdf_url ?? '')
  return {
    s2Id: '',
    title: w.title ?? w.display_name ?? '',
    authors: (w.authorships ?? []).map((a) => a.author.display_name).join('; '),
    year: w.publication_year ? String(w.publication_year) : '',
    venue: w.primary_location?.source?.display_name ?? '',
    doi: (w.doi ?? '').replace(/^https?:\/\/doi\.org\//i, ''),
    arxiv,
    citationCount: w.cited_by_count ?? null,
    pdfUrl: pdf,
    pdfSource: arxiv ? 'arXiv' : pdf ? 'Semantic Scholar' : '',
  }
}

async function openAlexLookup(q: { doi?: string; arxiv?: string; title?: string }): Promise<{ res: OAResult; id: string } | null> {
  try {
    if (q.doi) {
      const w = await fetchJson<OAWork>(`${OA}/works/doi:${encodeURIComponent(q.doi)}?${oaParams().slice(1)}`)
      return { res: fromOpenAlex(w), id: w.id }
    }
  } catch (e) {
    if ((e as { status?: number }).status !== 404) throw e
  }
  const query = q.title || (q.arxiv ? `arXiv ${q.arxiv}` : '')
  if (!query) return null
  const r = await fetchJson<{ results: OAWork[] }>(`${OA}/works?search=${encodeURIComponent(query.slice(0, 300))}&per-page=1${oaParams()}`)
  const w = r.results?.[0]
  return w ? { res: fromOpenAlex(w), id: w.id } : null
}

const fallbackable = (e: unknown) => {
  const st = (e as { status?: number }).status
  return st === 429 || st === undefined || st >= 500
}

/** Wie lookupS2, aber mit OpenAlex als Ausweichkatalog. */
export async function findOpenAccess(q: { doi?: string; arxiv?: string; title?: string }): Promise<OAResult | null> {
  try {
    return await lookupS2(q)
  } catch (e) {
    if (!fallbackable(e)) throw e
    return (await openAlexLookup(q))?.res ?? null
  }
}

export async function searchLiteratureAny(query: string, limit = 15, yearFrom?: number): Promise<OAResult[]> {
  try {
    return await searchLiterature(query, limit, yearFrom)
  } catch (e) {
    if (!fallbackable(e)) throw e
    const year = yearFrom ? `&filter=publication_year:>${yearFrom - 1}` : ''
    const r = await fetchJson<{ results: OAWork[] }>(`${OA}/works?search=${encodeURIComponent(query.slice(0, 300))}&per-page=${Math.min(50, limit)}${year}${oaParams()}`)
    return (r.results ?? []).map(fromOpenAlex).filter((x) => x.title)
  }
}

export async function citationsOfAny(q: { doi?: string; arxiv?: string; title?: string }, limit = 40) {
  try {
    return await citationsOf(q, limit)
  } catch (e) {
    if (!fallbackable(e)) throw e
    const base = await openAlexLookup(q)
    if (!base) return { paper: null, citing: [] as OAResult[] }
    const id = base.id.split('/').pop()
    const r = await fetchJson<{ results: OAWork[] }>(`${OA}/works?filter=cites:${id}&sort=cited_by_count:desc&per-page=${Math.min(50, limit)}${oaParams()}`)
    return { paper: base.res, citing: (r.results ?? []).map(fromOpenAlex).filter((x) => x.title) }
  }
}
