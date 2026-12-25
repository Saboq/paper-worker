import type { Annotation, Paper } from './model.ts'
import { t } from './lang.ts'

export interface Person {
  family: string
  given: string
}

const INITIALS = /^([A-ZÄÖÜ]\.?[\s-]?)+$/

/**
 * Autor:innen-Feld in Personen zerlegen. Unterstützt:
 *  "Ashish Vaswani; Noam Shazeer"      (Format der App, aus DOI/arXiv-Abruf)
 *  "Vaswani, Ashish and Shazeer, Noam" (BibTeX)
 *  "A. Muster, B. Beispiel"  /  "Muster, A., Beispiel, B."
 */
export function parseAuthors(s: string): Person[] {
  const raw = s.trim()
  if (!raw) return []
  let parts: string[]
  if (raw.includes(';')) parts = raw.split(';')
  else if (/\s(?:and|&|und)\s/i.test(raw)) parts = raw.split(/\s*,\s*(?=[^,]*\s(?:and|&|und)\s)|\s+(?:and|&|und)\s+/i)
  else {
    const c = raw.split(',').map((x) => x.trim())
    // "Muster, A., Beispiel, B." → Paare (Nachname, Initialen)
    if (c.length >= 2 && c.length % 2 === 0 && c.every((x, i) => (i % 2 ? INITIALS.test(x) : !INITIALS.test(x)))) {
      parts = []
      for (let i = 0; i < c.length; i += 2) parts.push(`${c[i]}, ${c[i + 1]}`)
    } else parts = c
  }
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      if (p.includes(',')) {
        const [family, ...rest] = p.split(',')
        return { family: family.trim(), given: rest.join(',').trim() }
      }
      const w = p.split(/\s+/)
      return { family: w[w.length - 1], given: w.slice(0, -1).join(' ') }
    })
}

export const formatAuthors = (people: Person[]) =>
  people.map((p) => [p.given, p.family].filter(Boolean).join(' ')).join('; ')

/** Kurzzitat im Fließtext, z.B. (Muster et al., 2024, S. 3) */
export function citeInline(p: Paper, page?: number): string {
  const fam = parseAuthors(p.authors).map((a) => a.family)
  const who =
    fam.length === 0
      ? t(`„${shortTitle(p.title)}“`, `“${shortTitle(p.title)}”`)
      : fam.length === 1
        ? fam[0]
        : fam.length === 2
          ? `${fam[0]} & ${fam[1]}`
          : `${fam[0]} et al.`
  return `(${who}, ${p.year || t('o. J.', 'n.d.')}${page ? `, ${t('S.', 'p.')} ${page}` : ''})`
}

/** Wörtliches Zitat inkl. Beleg – für die Zwischenablage. */
export const quoteWithCite = (a: Annotation, p: Paper) =>
  a.type === 'clip'
    ? `${a.caption || t('Abbildung', 'Figure')} ${citeInline(p, a.page)}`
    : `${quoted((a.text ?? '').replace(/\s+/g, ' ').trim())} ${citeInline(p, a.page)}`

/** Anführungszeichen der gewählten Sprache. */
export const quoted = (s: string) => t(`„${s}“`, `“${s}”`)

const shortTitle = (t: string) => {
  const w = t.split(/\s+/)
  return w.slice(0, 4).join(' ') + (w.length > 4 ? ' …' : '')
}

/** Literaturverzeichnis-Eintrag (APA-ähnlich). */
export function fullReference(p: Paper): string {
  const people = parseAuthors(p.authors)
  const initials = (g: string) =>
    g
      .split(/[\s-]+/)
      .filter(Boolean)
      .map((x) => x[0].toUpperCase() + '.')
      .join(' ')
  const names = people.map((a) => (a.given ? `${a.family}, ${initials(a.given)}` : a.family))
  const authors =
    names.length <= 1
      ? (names[0] ?? '')
      : names.length === 2
        ? `${names[0]}, & ${names[1]}`
        : `${names.slice(0, -1).join(', ')}, & ${names[names.length - 1]}`
  const s = p.source
  let venue = s.venue
  if (venue && s.volume) venue += `, ${s.volume}${s.issue ? `(${s.issue})` : ''}`
  if (venue && s.pages) venue += `, ${s.pages}`
  const link = s.doi ? `https://doi.org/${s.doi}` : s.arxiv ? `https://arxiv.org/abs/${s.arxiv}` : s.url
  return [authors && `${authors} (${p.year || t('o. J.', 'n.d.')}).`, `${p.title}.`, venue && `${venue}.`, link]
    .filter(Boolean)
    .join(' ')
}

const ascii = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss')
    .replace(/[^A-Za-z0-9]/g, '')

const STOP = /^(an?|the|on|of|for|in|to|and|towards?|with|via|is|are|der|die|das|eine?|zur|zum|über|und)$/i

/** Zitierschlüssel wie bei Google Scholar: nachname + Jahr + erstes Titelwort → vaswani2017attention */
export function citeKey(p: Paper): string {
  if (p.source.citeKey.trim()) return p.source.citeKey.trim()
  const fam = ascii(parseAuthors(p.authors)[0]?.family ?? '').toLowerCase() || 'anon'
  const word = ascii(p.title.split(/\s+/).find((w) => !STOP.test(w) && /\w/.test(w)) ?? '').toLowerCase()
  return `${fam}${p.year || ''}${word}`
}

const bibEscape = (s: string) => s.replace(/([&%$#_])/g, '\\$1')

export function toBibtex(p: Paper, key = citeKey(p)): string {
  const s = p.source
  const type = s.arxiv && !s.venue ? 'misc' : s.entryType
  const people = parseAuthors(p.authors)
  const venueField =
    type === 'inproceedings'
      ? 'booktitle'
      : type === 'book' || type === 'techreport'
        ? 'publisher'
        : type === 'phdthesis'
          ? 'school'
          : 'journal'
  const f: [string, string][] = [
    ['title', `{${bibEscape(p.title)}}`],
    ['author', people.map((a) => (a.given ? `${a.family}, ${a.given}` : a.family)).join(' and ')],
    ['year', p.year],
    [venueField, bibEscape(s.venue)],
    ['volume', s.volume],
    ['number', s.issue],
    ['pages', s.pages.replace(/\s*[-–]+\s*/g, '--')],
    ['doi', s.doi],
  ]
  if (s.arxiv) f.push(['eprint', s.arxiv], ['archivePrefix', 'arXiv'])
  f.push(['url', s.url || (s.doi ? `https://doi.org/${s.doi}` : s.arxiv ? `https://arxiv.org/abs/${s.arxiv}` : '')])
  const body = f
    .filter(([, v]) => v && v.trim())
    .map(([k, v]) => `  ${k} = {${v}}`)
    .join(',\n')
  return `@${type}{${key},\n${body}\n}`
}

/** BibTeX-Datei für mehrere Papers – doppelte Schlüssel bekommen a, b, c… */
export function toBibFile(papers: Paper[]): string {
  const seen = new Map<string, number>()
  return papers
    .map((p) => {
      let k = citeKey(p)
      const n = seen.get(k) ?? 0
      seen.set(k, n + 1)
      if (n) k += String.fromCharCode(96 + n)
      return toBibtex(p, k)
    })
    .join('\n\n')
}

/** In die Zwischenablage kopieren und kurz bestätigen. */
export async function copyText(text: string, msg = 'Kopiert') {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // Fallback für Browser ohne Clipboard-API-Berechtigung
    const ta = document.createElement('textarea')
    ta.value = text
    document.body.append(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
  }
  const el = document.createElement('div')
  el.className = 'toast'
  el.textContent = `✓ ${msg}`
  document.body.append(el)
  setTimeout(() => el.remove(), 1800)
}

/* ---------- DOI / arXiv erkennen ---------- */

export type SourceId = { kind: 'doi' | 'arxiv'; id: string }

const DOI_RE = /\b(10\.\d{4,9}\/[^\s"<>{}]+)/i
const ARXIV_NEW = /(?:arxiv(?:\.org\/(?:abs|pdf)\/|:\s*)|^)(\d{4}\.\d{4,5})(?:v\d+)?/i
const ARXIV_OLD = /(?:arxiv(?:\.org\/(?:abs|pdf)\/|:\s*)|^)([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?/i

const cleanDoi = (d: string) => d.replace(/[.,;:)\]]+$/, '').replace(/\.pdf$/i, '')

/** Nutzer-Eingabe deuten: DOI, doi.org-Link, arXiv-ID, arXiv-Link. */
export function parseSourceId(input: string): SourceId | null {
  const s = input.trim()
  if (!s) return null
  const arxivDoi = s.match(/10\.48550\/arxiv\.(\S+)/i)
  if (arxivDoi) return { kind: 'arxiv', id: arxivDoi[1].replace(/v\d+$/, '') }
  const doi = s.match(DOI_RE)
  if (doi) return { kind: 'doi', id: cleanDoi(doi[1]) }
  const ax = s.match(ARXIV_NEW) ?? s.match(ARXIV_OLD)
  if (ax) return { kind: 'arxiv', id: ax[1] }
  return null
}

/** DOI oder arXiv-ID im extrahierten PDF-Text finden (erste Seiten). */
export function detectSourceId(text: string): string {
  const ax = text.match(/arxiv:\s*(\d{4}\.\d{4,5})(v\d+)?/i) ?? text.match(/arxiv\.org\/abs\/(\d{4}\.\d{4,5})/i)
  const doi = text.match(DOI_RE)
  if (doi && !/^10\.48550/i.test(doi[1])) return 'doi:' + cleanDoi(doi[1])
  if (ax) return 'arxiv:' + ax[1]
  return ''
}

/** Sieht der Titel wie ein arXiv-/Dateiname statt eines echten Titels aus (z.B. "1706.03762v2")? */
export const looksLikeIdTitle = (t: string) =>
  /^\s*(arxiv[:_ ]?)?\d{4}\.\d{4,5}(v\d+)?\s*$/i.test(t) || /^\s*[a-z-]+\/\d{7}(v\d+)?\s*$/i.test(t) || /^\s*$/.test(t)
