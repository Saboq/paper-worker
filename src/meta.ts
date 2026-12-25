import { formatAuthors, parseSourceId, type Person } from './cite'
import type { EntryType, Source } from './db'

export interface FetchedMeta {
  title: string
  authors: string
  year: string
  source: Partial<Source>
}

/** Metadaten zu einer DOI oder arXiv-ID aus öffentlichen Katalogen holen. */
export async function lookupMeta(input: string): Promise<FetchedMeta> {
  const id = parseSourceId(input)
  if (!id) throw new Error('Keine gültige DOI oder arXiv-ID erkannt. Beispiele: 10.1145/3292500.3330701 oder 1706.03762')
  return id.kind === 'doi' ? fromCrossref(id.id) : fromArxiv(id.id)
}

async function getJson(url: string) {
  let r: Response
  try {
    r = await fetch(url, { headers: { Accept: 'application/json' } })
  } catch {
    throw new Error('Keine Verbindung zum Katalog – bist du online?')
  }
  if (r.status === 404) throw new Error('Nicht gefunden – bitte ID prüfen.')
  if (!r.ok) throw new Error(`Dienst antwortet mit Fehler ${r.status}.`)
  return r.json()
}

const CROSSREF_TYPES: Record<string, EntryType> = {
  'journal-article': 'article',
  'proceedings-article': 'inproceedings',
  'book-chapter': 'inproceedings',
  book: 'book',
  monograph: 'book',
  dissertation: 'phdthesis',
  report: 'techreport',
  'posted-content': 'misc',
}

async function fromCrossref(doi: string): Promise<FetchedMeta> {
  const { message: m } = await getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`)
  const people: Person[] = (m.author ?? []).map((a: { given?: string; family?: string; name?: string }) => ({
    given: a.given ?? '',
    family: a.family ?? a.name ?? '',
  }))
  const date = m['published-print'] ?? m['published-online'] ?? m.issued ?? m.created
  return {
    title: clean(m.title?.[0] ?? ''),
    authors: formatAuthors(people),
    year: String(date?.['date-parts']?.[0]?.[0] ?? ''),
    source: {
      entryType: CROSSREF_TYPES[m.type] ?? 'article',
      venue: clean(m['container-title']?.[0] ?? m.publisher ?? ''),
      volume: m.volume ?? '',
      issue: m.issue ?? '',
      pages: m.page ?? '',
      doi: m.DOI ?? doi,
      url: m.URL ?? '',
    },
  }
}

/**
 * arXiv: Die arXiv-API erlaubt keine Browser-Anfragen (kein CORS). Deshalb zuerst DataCite,
 * wo jedes arXiv-Paper unter der DOI 10.48550/arXiv.<id> registriert ist.
 * Ist das Preprint inzwischen veröffentlicht, werden Venue-Daten von Crossref ergänzt.
 */
async function fromArxiv(id: string): Promise<FetchedMeta> {
  let meta: FetchedMeta
  let publishedDoi = ''
  try {
    ;({ meta, publishedDoi } = await fromDatacite(id))
  } catch (err) {
    try {
      ;({ meta, publishedDoi } = await fromArxivApi(id))
    } catch {
      throw err instanceof Error ? err : new Error(String(err))
    }
  }
  if (publishedDoi) {
    try {
      const cr = await fromCrossref(publishedDoi)
      meta.source = { ...meta.source, ...cr.source, arxiv: id }
      meta.year = cr.year || meta.year
    } catch {
      meta.source.doi = publishedDoi
    }
  }
  return meta
}

async function fromArxivApi(id: string): Promise<{ meta: FetchedMeta; publishedDoi: string }> {
  const r = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`)
  if (!r.ok) throw new Error(String(r.status))
  const xml = new DOMParser().parseFromString(await r.text(), 'application/xml')
  const e = xml.querySelector('entry')
  const title = e?.querySelector('title')?.textContent ?? ''
  if (!e || !title || /^error$/i.test(title.trim())) throw new Error('Nicht gefunden – bitte arXiv-ID prüfen.')
  const people = [...e.querySelectorAll('author > name')].map((n) => splitName(n.textContent ?? ''))
  return {
    meta: {
      title: clean(title),
      authors: formatAuthors(people),
      year: (e.querySelector('published')?.textContent ?? '').slice(0, 4),
      source: {
        entryType: 'misc',
        arxiv: id,
        url: `https://arxiv.org/abs/${id}`,
        venue: clean(e.getElementsByTagName('arxiv:journal_ref')[0]?.textContent ?? ''),
      },
    },
    publishedDoi: e.getElementsByTagName('arxiv:doi')[0]?.textContent ?? '',
  }
}

async function fromDatacite(id: string): Promise<{ meta: FetchedMeta; publishedDoi: string }> {
  const { data } = await getJson(`https://api.datacite.org/dois/${encodeURIComponent('10.48550/arXiv.' + id)}`)
  const a = data.attributes
  const people: Person[] = (a.creators ?? []).map((c: { givenName?: string; familyName?: string; name?: string }) =>
    c.familyName ? { given: c.givenName ?? '', family: c.familyName } : splitName(c.name ?? ''),
  )
  // Verweis auf die veröffentlichte Version (falls vorhanden)
  const rel = (a.relatedIdentifiers ?? []).find(
    (r: { relationType?: string; relatedIdentifierType?: string; relatedIdentifier?: string }) =>
      r.relatedIdentifierType === 'DOI' && /IsVersionOf|IsPreviousVersionOf|IsIdenticalTo/.test(r.relationType ?? ''),
  )
  return {
    meta: {
      title: clean(a.titles?.[0]?.title ?? ''),
      authors: formatAuthors(people),
      year: String(a.publicationYear ?? ''),
      source: { entryType: 'misc', arxiv: id, url: `https://arxiv.org/abs/${id}` },
    },
    publishedDoi: rel?.relatedIdentifier ?? '',
  }
}

const splitName = (n: string): Person => {
  const s = n.trim()
  if (s.includes(',')) {
    const [family, given] = s.split(',')
    return { family: family.trim(), given: (given ?? '').trim() }
  }
  const w = s.split(/\s+/)
  return { family: w[w.length - 1] ?? '', given: w.slice(0, -1).join(' ') }
}

/** Zeilenumbrüche und JATS/HTML-Tags aus Titeln entfernen. */
const clean = (s: string) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
