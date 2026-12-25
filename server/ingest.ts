import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { detectSourceId, formatAuthors, looksLikeIdTitle, parseSourceId, type Person } from '../src/cite.ts'
import { emptyBrief, emptySource, normalizePaper, uid, type EntryType, type Paper, type Source } from '../src/model.ts'
import { fetchJson, fetchPdf } from './net.ts'
import * as store from './store.ts'
import { t } from '../src/lang.ts'

/**
 * PDFs serverseitig verarbeiten – unabhängig davon, ob die App geöffnet ist (Agenten/MCP, Eingangsordner):
 * Text je Seite auslesen, Seitenzahl, DOI/arXiv-ID erkennen, Metadaten (Crossref/DataCite) holen,
 * Datei lesbar benennen ("Vaswani et al. (2017) - Attention Is All You Need.pdf").
 */

const EXTRACT_TIMEOUT_MS = Number(process.env.PDF_TIMEOUT_SECONDS ?? 90) * 1000

/**
 * Text aus einem PDF lesen – in einem eigenen Worker-Thread mit Zeit- und Speichergrenze.
 * Hängt ein (defektes/bösartiges) PDF, wird der Worker beendet; der Server bleibt erreichbar.
 */
export function extract(bytes: Buffer): Promise<{ pages: string[]; title: string; author: string }> {
  return new Promise((ok, fail) => {
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    const worker = new Worker(new URL('./extract-worker.ts', import.meta.url), {
      workerData: { bytes: copy },
      transferList: [copy],
      execArgv: [], // keine Startoptionen des Servers erben (z.B. --watch-path)
      resourceLimits: { maxOldGenerationSizeMb: 768, maxYoungGenerationSizeMb: 64 },
    })
    const timer = setTimeout(() => {
      worker.terminate()
      fail(new Error(t(`PDF-Auswertung nach ${EXTRACT_TIMEOUT_MS / 1000} s abgebrochen (Datei defekt oder zu komplex)`, `PDF processing stopped after ${EXTRACT_TIMEOUT_MS / 1000} s (file damaged or too complex)`)))
    }, EXTRACT_TIMEOUT_MS)
    const done = () => clearTimeout(timer)
    worker.once('message', (m: { ok: boolean; pages: string[]; title: string; author: string; error?: string }) => {
      done()
      worker.terminate()
      if (m.ok) ok({ pages: m.pages, title: m.title, author: m.author })
      else fail(new Error(`${t('PDF nicht lesbar', 'PDF cannot be read')}: ${m.error}`))
    })
    worker.once('error', (e: Error) => {
      done()
      fail(new Error(`${t('PDF-Auswertung fehlgeschlagen', 'PDF processing failed')}: ${e.message}`))
    })
    worker.once('exit', (code) => {
      done()
      if (code !== 0) fail(new Error(t('PDF-Auswertung abgebrochen (Speichergrenze überschritten?)', 'PDF processing aborted (memory limit exceeded?)')))
    })
  })
}

/* ---------------- Metadaten (Crossref / DataCite) ---------------- */

const TYPES: Record<string, EntryType> = { 'journal-article': 'article', 'proceedings-article': 'inproceedings', 'book-chapter': 'inproceedings', book: 'book', dissertation: 'phdthesis', report: 'techreport', 'posted-content': 'misc' }
const clean = (s: string) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()

export async function lookupMetadata(input: string): Promise<{ title: string; authors: string; year: string; source: Partial<Source> }> {
  const id = parseSourceId(input)
  if (!id) throw new Error(t('Keine gültige DOI oder arXiv-ID', 'Not a valid DOI or arXiv ID'))
  if (id.kind === 'doi') {
    const { message: m } = await fetchJson<{ message: Record<string, any> }>(`https://api.crossref.org/works/${encodeURIComponent(id.id)}`) // eslint-disable-line @typescript-eslint/no-explicit-any
    const people: Person[] = (m.author ?? []).map((a: { given?: string; family?: string; name?: string }) => ({ given: a.given ?? '', family: a.family ?? a.name ?? '' }))
    const date = m['published-print'] ?? m['published-online'] ?? m.issued
    return {
      title: clean(m.title?.[0] ?? ''),
      authors: formatAuthors(people),
      year: String(date?.['date-parts']?.[0]?.[0] ?? ''),
      source: { entryType: TYPES[m.type] ?? 'article', venue: clean(m['container-title']?.[0] ?? ''), volume: m.volume ?? '', issue: m.issue ?? '', pages: m.page ?? '', doi: m.DOI ?? id.id, url: m.URL ?? '' },
    }
  }
  const { data } = await fetchJson<{ data: { attributes: Record<string, any> } }>(`https://api.datacite.org/dois/${encodeURIComponent('10.48550/arXiv.' + id.id)}`) // eslint-disable-line @typescript-eslint/no-explicit-any
  const a = data.attributes
  const people: Person[] = (a.creators ?? []).map((c: { givenName?: string; familyName?: string; name?: string }) =>
    c.familyName ? { given: c.givenName ?? '', family: c.familyName } : { given: (c.name ?? '').split(',')[1]?.trim() ?? '', family: (c.name ?? '').split(',')[0].trim() },
  )
  return { title: clean(a.titles?.[0]?.title ?? ''), authors: formatAuthors(people), year: String(a.publicationYear ?? ''), source: { entryType: 'misc', arxiv: id.id, url: `https://arxiv.org/abs/${id.id}` } }
}

function idCandidate(p: Paper) {
  if (p.source.doi) return p.source.doi
  if (p.source.arxiv) return 'arXiv:' + p.source.arxiv
  const fromName = parseSourceId(p.fileName.replace(/\.pdf$/i, '').replace(/^arxiv[_-]?/i, ''))
  if (fromName && (fromName.kind === 'arxiv' || /^10\./.test(fromName.id))) return fromName.kind === 'arxiv' ? 'arXiv:' + fromName.id : fromName.id
  return p.detectedId.replace(/^doi:/, '').replace(/^arxiv:/, 'arXiv:')
}

/** Metadaten holen, wenn eine ID bekannt ist und noch keine Katalogdaten vorliegen. */
export async function enrich(paperId: string, force = false): Promise<boolean> {
  const p = normalizePaper(store.get('papers', paperId) as unknown as Paper)
  if (!force && (p.source.doi || p.source.arxiv) && !looksLikeIdTitle(p.title)) return false
  const id = idCandidate(p)
  if (!id) return false
  const m = await lookupMetadata(id)
  store.patch('papers', paperId, {
    title: m.title || p.title,
    authors: m.authors || p.authors,
    year: m.year || p.year,
    source: { ...p.source, ...Object.fromEntries(Object.entries(m.source).filter(([, v]) => v)) },
  })
  return true
}

/** Text eines vorhandenen Papers indexieren (+ Seitenzahl, ID-Erkennung) und Metadaten ergänzen. */
export async function processPaper(paperId: string) {
  const file = store.readFile(paperId)
  if (!file) return
  const { pages } = await extract(file.bytes)
  const p = normalizePaper(store.get('papers', paperId) as unknown as Paper)
  store.delWhere('texts', 'paperId', [paperId])
  store.bulkPut('texts', pages.map((text, i) => ({ paperId, page: i + 1, text })))
  store.patch('papers', paperId, { indexed: true, pageCount: p.pageCount || pages.length, detectedId: p.detectedId || detectSourceId(pages.slice(0, 2).join(' ')) })
  await enrich(paperId).catch(() => false)
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

/** Neues PDF aufnehmen (aus Bytes). Duplikate (gleicher Inhalt) liefern das vorhandene Paper zurück. */
export async function ingestPdf(bytes: Buffer, opts: { fileName: string; projectId: string | null; meta?: Partial<Paper> }): Promise<{ paper: Paper; duplicate: boolean }> {
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error(t('Keine PDF-Datei', 'Not a PDF file'))
  const hash = sha(bytes)
  const dup = store.all('papers').find((p) => p.sha256 === hash)
  if (dup) return { paper: normalizePaper(dup as unknown as Paper), duplicate: true }
  const { pages, title, author } = await extract(bytes)
  const now = Date.now()
  const base = opts.fileName.replace(/\.pdf$/i, '')
  const paper: Paper = {
    id: uid(),
    projectId: opts.projectId,
    title: title.length > 3 && !/^(untitled|microsoft word|document)/i.test(title) ? title : base.replace(/_+/g, ' '),
    authors: /anonymous/i.test(author) ? '' : author,
    year: '',
    fileName: opts.fileName,
    addedAt: now,
    openedAt: now,
    pageCount: pages.length,
    lastPage: 1,
    zoom: 0,
    status: 'neu',
    tags: [],
    brief: emptyBrief(),
    source: emptySource(),
    indexed: true,
    detectedId: detectSourceId(pages.slice(0, 2).join(' ')),
    sha256: hash,
    ...opts.meta,
  }
  store.put('papers', paper as unknown as Record<string, unknown>)
  store.saveFile(paper.id, bytes)
  store.bulkPut('texts', pages.map((text, i) => ({ paperId: paper.id, page: i + 1, text })))
  await enrich(paper.id).catch(() => false)
  return { paper: normalizePaper(store.get('papers', paper.id) as unknown as Paper), duplicate: false }
}

/** PDF zu einem vorhandenen Eintrag legen (nachreichen oder, mit replace, ersetzen). */
export async function attachPdf(paperId: string, bytes: Buffer, replace = false): Promise<Paper> {
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error(t('Keine PDF-Datei', 'Not a PDF file'))
  if (!store.get('papers', paperId)) throw new Error(t('Paper nicht gefunden', 'Paper not found'))
  if (store.fileInfo(paperId) && !replace) throw new Error(t('Dieses Paper hat schon ein PDF. Zum Ersetzen replace angeben – Markierungen bleiben an ihren alten Positionen.', 'This paper already has a PDF. Pass replace to replace it – highlights stay at their old positions.'))
  const hash = sha(bytes)
  const other = store.all('papers').find((p) => p.sha256 === hash && p.id !== paperId)
  if (other) throw new Error(`${t('Dieses PDF gehört schon zu einem anderen Paper', 'This PDF already belongs to another paper')}: [${other.id}] ${other.title}`)
  await extract(bytes) // erst prüfen, ob es lesbar ist
  store.saveFile(paperId, bytes)
  store.patch('papers', paperId, { sha256: hash, pageCount: 0 })
  await processPaper(paperId)
  return normalizePaper(store.get('papers', paperId) as unknown as Paper)
}

/** PDF von einer Adresse importieren (arXiv-Abstract-, ACL-, OpenReview-Links werden umgebogen). */
export async function ingestUrl(url: string, projectId: string | null, meta?: Partial<Paper>) {
  const ax = /arxiv\.org\/(?:abs|pdf)\/([^?#]+?)(?:\.pdf)?(?:[?#]|$)/.exec(url)
  const or = /openreview\.net\/forum\?id=([\w-]+)/.exec(url)
  const pdfUrl = ax ? `https://arxiv.org/pdf/${ax[1]}` : or ? `https://openreview.net/pdf?id=${or[1]}` : url
  const { bytes } = await fetchPdf(pdfUrl)
  const name = decodeURIComponent(new URL(pdfUrl).pathname.split('/').pop() || 'paper').replace(/\.pdf$/i, '') + '.pdf'
  return ingestPdf(bytes, { fileName: name, projectId, meta })
}

/** Hintergrund: Papers ohne Index (z.B. ältere Importe) serverseitig verarbeiten. */
let sweeping = false
export function startIngestSweeper() {
  const sweep = async () => {
    if (sweeping) return
    sweeping = true
    try {
      for (const p of store.all('papers').filter((x) => !x.indexed)) {
        try {
          await processPaper(String(p.id))
        } catch (e) {
          console.warn('Verarbeitung fehlgeschlagen:', p.title, e instanceof Error ? e.message : e)
          store.patch('papers', String(p.id), { indexed: true }) // nicht endlos wiederholen
        }
      }
    } finally {
      sweeping = false
    }
  }
  setInterval(sweep, 15_000).unref()
  setTimeout(sweep, 3000)
}
