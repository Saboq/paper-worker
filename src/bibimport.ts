import { formatAuthors, parseAuthors, parseSourceId, type Person } from './cite.ts'
import type { EntryType, Paper, Source } from './model.ts'

/** Ein Literatureintrag aus BibTeX, RIS oder CSL-JSON (Zotero-Export). */
export interface ImportEntry {
  title: string
  authors: string // App-Format: "Vorname Nachname; …"
  year: string
  source: Partial<Source>
  tags: string[]
  files: string[] // referenzierte PDF-Pfade (Zotero "file"-Feld, RIS L1)
}

/* ---------------- BibTeX ---------------- */

const LATEX: [RegExp, string][] = [
  [/\\"\{?a\}?/g, 'ä'], [/\\"\{?o\}?/g, 'ö'], [/\\"\{?u\}?/g, 'ü'], [/\\"\{?A\}?/g, 'Ä'], [/\\"\{?O\}?/g, 'Ö'], [/\\"\{?U\}?/g, 'Ü'],
  [/\\ss\{?\}?/g, 'ß'], [/\\'\{?e\}?/g, 'é'], [/\\`\{?e\}?/g, 'è'], [/\\'\{?a\}?/g, 'á'], [/\\'\{?o\}?/g, 'ó'], [/\\'\{?i\}?/g, 'í'],
  [/\\~\{?n\}?/g, 'ñ'], [/\\c\{?c\}?/g, 'ç'], [/\\&/g, '&'], [/\\%/g, '%'], [/\\_/g, '_'], [/---/g, '—'], [/--/g, '–'], [/~/g, ' '],
]
const delatex = (s: string) => {
  let out = s
  for (const [re, r] of LATEX) out = out.replace(re, r)
  return out.replace(/\\[a-zA-Z]+\s*/g, '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
}

const BIB_TYPES: Record<string, EntryType> = {
  article: 'article',
  inproceedings: 'inproceedings',
  conference: 'inproceedings',
  incollection: 'inproceedings',
  book: 'book',
  phdthesis: 'phdthesis',
  mastersthesis: 'phdthesis',
  techreport: 'techreport',
}

export function parseBibtex(src: string): ImportEntry[] {
  const out: ImportEntry[] = []
  let i = 0
  while ((i = src.indexOf('@', i)) !== -1) {
    const m = /^@(\w+)\s*\{/.exec(src.slice(i))
    if (!m) {
      i++
      continue
    }
    const type = m[1].toLowerCase()
    let j = i + m[0].length
    // Ende des Eintrags über Klammer-Tiefe finden
    let depth = 1
    const start = j
    while (j < src.length && depth > 0) {
      if (src[j] === '{') depth++
      else if (src[j] === '}') depth--
      j++
    }
    const body = src.slice(start, j - 1)
    i = j
    if (['comment', 'preamble', 'string'].includes(type)) continue
    const fields: Record<string, string> = {}
    const comma = body.indexOf(',')
    let k = comma + 1
    while (k < body.length) {
      const fm = /^\s*([\w-]+)\s*=\s*/.exec(body.slice(k))
      if (!fm) break
      k += fm[0].length
      let val = ''
      if (body[k] === '{') {
        let d = 0
        const s0 = k
        do {
          if (body[k] === '{') d++
          else if (body[k] === '}') d--
          k++
        } while (k < body.length && d > 0)
        val = body.slice(s0 + 1, k - 1)
      } else if (body[k] === '"') {
        const e = body.indexOf('"', k + 1)
        val = body.slice(k + 1, e)
        k = e + 1
      } else {
        const e = body.slice(k).search(/[,\n]/)
        val = body.slice(k, e === -1 ? undefined : k + e)
        k += e === -1 ? body.length : e
      }
      fields[fm[1].toLowerCase()] = val
      k = body.indexOf(',', k)
      if (k === -1) break
      k++
    }
    if (!fields.title) continue
    const people: Person[] = (fields.author ?? '')
      .split(/\s+and\s+/i)
      .map((a) => delatex(a))
      .filter(Boolean)
      .map((a) => (a.includes(',') ? { family: a.split(',')[0].trim(), given: a.split(',').slice(1).join(',').trim() } : parseAuthors(a)[0]))
      .filter(Boolean)
    const eprint = fields.eprint && /arxiv/i.test(fields.archiveprefix ?? fields.eprinttype ?? '') ? fields.eprint : ''
    const arx = eprint || parseSourceId(fields.url ?? '')?.id || ''
    out.push({
      title: delatex(fields.title),
      authors: formatAuthors(people),
      year: (fields.year ?? fields.date ?? '').match(/\d{4}/)?.[0] ?? '',
      source: {
        entryType: BIB_TYPES[type] ?? 'misc',
        venue: delatex(fields.journal ?? fields.booktitle ?? fields.journaltitle ?? fields.publisher ?? fields.school ?? fields.institution ?? ''),
        volume: fields.volume ?? '',
        issue: fields.number ?? fields.issue ?? '',
        pages: delatex(fields.pages ?? ''),
        doi: (fields.doi ?? '').replace(/^https?:\/\/doi\.org\//i, ''),
        arxiv: /^\d{4}\.\d{4,5}/.test(arx) ? arx.replace(/v\d+$/, '') : '',
        url: fields.url ?? '',
        citeKey: body.slice(0, comma).trim(),
      },
      tags: (fields.keywords ?? '').split(/[,;]/).map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 8),
      // Zotero: file = {Full Text PDF:files/12/Vaswani - 2017 - Attention.pdf:application/pdf;…}
      files: (fields.file ?? '')
        .split(';')
        .map((f) => f.split(':').find((x) => /\.pdf$/i.test(x)) ?? '')
        .filter(Boolean),
    })
  }
  return out
}

/* ---------------- RIS ---------------- */

const RIS_TYPES: Record<string, EntryType> = { JOUR: 'article', CONF: 'inproceedings', CPAPER: 'inproceedings', BOOK: 'book', CHAP: 'inproceedings', THES: 'phdthesis', RPRT: 'techreport' }

export function parseRis(src: string): ImportEntry[] {
  const out: ImportEntry[] = []
  let cur: Record<string, string[]> = {}
  for (const line of src.split(/\r?\n/)) {
    const m = /^([A-Z][A-Z0-9])  - ?(.*)$/.exec(line)
    if (!m) continue
    const [, tag, val] = m
    if (tag === 'ER') {
      const g = (t: string) => cur[t]?.[0] ?? ''
      const title = g('TI') || g('T1')
      if (title) {
        const people = [...(cur.AU ?? []), ...(cur.A1 ?? [])].map((a) => ({ family: a.split(',')[0].trim(), given: a.split(',').slice(1).join(',').trim() }))
        const sp = g('SP')
        const ep = g('EP')
        out.push({
          title: title.trim(),
          authors: formatAuthors(people),
          year: (g('PY') || g('Y1') || g('DA')).match(/\d{4}/)?.[0] ?? '',
          source: {
            entryType: RIS_TYPES[g('TY')] ?? 'misc',
            venue: g('JO') || g('T2') || g('JF') || g('BT') || g('PB'),
            volume: g('VL'),
            issue: g('IS'),
            pages: sp && ep ? `${sp}–${ep}` : sp,
            doi: g('DO').replace(/^https?:\/\/doi\.org\//i, ''),
            url: g('UR'),
          },
          tags: (cur.KW ?? []).map((t) => t.toLowerCase()).slice(0, 8),
          files: [...(cur.L1 ?? []), ...(cur.L4 ?? [])].filter((f) => /\.pdf$/i.test(f)),
        })
      }
      cur = {}
    } else (cur[tag] ??= []).push(val)
  }
  return out
}

/* ---------------- CSL-JSON (Zotero "Better CSL JSON" / "CSL JSON") ---------------- */

export function parseCslJson(src: string): ImportEntry[] {
  const data = JSON.parse(src) as Record<string, unknown>[]
  if (!Array.isArray(data)) return []
  const types: Record<string, EntryType> = { 'article-journal': 'article', 'paper-conference': 'inproceedings', book: 'book', thesis: 'phdthesis', report: 'techreport' }
  return data
    .filter((d) => typeof d.title === 'string')
    .map((d) => {
      const authors = ((d.author as { family?: string; given?: string; literal?: string }[]) ?? []).map((a) => ({ family: a.family ?? a.literal ?? '', given: a.given ?? '' }))
      const issued = d.issued as { 'date-parts'?: number[][] } | undefined
      return {
        title: String(d.title),
        authors: formatAuthors(authors),
        year: String(issued?.['date-parts']?.[0]?.[0] ?? ''),
        source: {
          entryType: types[String(d.type)] ?? 'misc',
          venue: String(d['container-title'] ?? d.publisher ?? ''),
          volume: String(d.volume ?? ''),
          issue: String(d.issue ?? ''),
          pages: String(d.page ?? ''),
          doi: String(d.DOI ?? ''),
          url: String(d.URL ?? ''),
          citeKey: String(d['citation-key'] ?? d.id ?? '').replace(/^http.*/, ''),
        },
        tags: [],
        files: [],
      }
    })
}

export function parseAny(name: string, text: string): ImportEntry[] {
  if (/\.bib$/i.test(name)) return parseBibtex(text)
  if (/\.ris$/i.test(name)) return parseRis(text)
  if (/\.json$/i.test(name)) return parseCslJson(text)
  return []
}

export const normTitle = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/** Gibt es das Werk schon? Abgleich über DOI, arXiv-ID oder (normalisierten) Titel. */
export function findDuplicate(e: ImportEntry, papers: Paper[]): Paper | undefined {
  const doi = e.source.doi?.toLowerCase()
  const t = normTitle(e.title)
  return papers.find(
    (p) =>
      (doi && p.source?.doi?.toLowerCase() === doi) ||
      (e.source.arxiv && p.source?.arxiv === e.source.arxiv) ||
      (t.length > 12 && normTitle(p.title) === t),
  )
}

/** Passendes PDF zu einem Eintrag: zuerst über den Dateipfad aus Zotero, sonst über den Titel im Dateinamen. */
export function matchPdf(e: ImportEntry, pdfs: File[]): File | undefined {
  const base = (p: string) => p.split(/[\\/]/).pop()!.toLowerCase()
  for (const f of e.files) {
    const hit = pdfs.find((x) => base(x.webkitRelativePath || x.name) === base(f))
    if (hit) return hit
  }
  const t = normTitle(e.title).slice(0, 35)
  if (t.length < 12) return undefined
  return pdfs.find((x) => normTitle(x.name.replace(/\.pdf$/i, '')).includes(t))
}
