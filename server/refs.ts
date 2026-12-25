import { normalizePaper, type PageText, type Paper, type PaperLink, type Reference } from '../src/model.ts'
import * as store from './store.ts'

/**
 * Literaturverzeichnis-Analyse (rein lokal, aus dem indexierten Volltext):
 *  1. Abschnitt "References/Bibliography/Literatur" im hinteren Teil des Papers finden
 *  2. in einzelne Einträge zerlegen ([1]-Stil oder Autor-Jahr-Stil) und Titel/Jahr/DOI/arXiv herauslesen
 *  3. mit der eigenen Bibliothek abgleichen (Titel, DOI, arXiv)
 * Ergebnis: welche eigenen Papers zitiert werden (→ Vorschläge für „baut auf“) und welche
 * häufig zitierten Werke fehlen (→ Lücken im Survey).
 */

export const titleKey = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 90)

const HEADING = /\b(References|REFERENCES|Bibliography|BIBLIOGRAPHY|Literaturverzeichnis|LITERATURVERZEICHNIS|Literatur|Works Cited|Cited Literature)\b/g

export function referenceSection(pages: string[]): string {
  if (!pages.length) return ''
  const start = Math.floor(pages.length * 0.3)
  const text = pages.slice(start).join(' ')
  const heads = [...text.matchAll(HEADING)]
  if (!heads.length) return ''
  const h = heads[heads.length - 1]
  let sec = text.slice((h.index ?? 0) + h[0].length)
  const app = sec.search(/\b(Appendix|APPENDIX|Supplementary Material|SUPPLEMENTARY)\b/)
  if (app > 1500) sec = sec.slice(0, app)
  return sec.slice(0, 80_000)
}

export function splitEntries(sec: string): string[] {
  // Stil 1: [1] … [2] …
  const bracket = sec.split(/\s*\[\d{1,3}\]\s+/).map((s) => s.trim()).filter((s) => s.length > 25)
  if (bracket.length >= 4) return bracket
  // Stil 2: "1. Autor …" (nummeriert)
  const numbered = sec.split(/\s(?=\d{1,3}\.\s+[A-Z][\p{L}'’-]+,?\s)/u).map((s) => s.replace(/^\d{1,3}\.\s+/, '').trim())
  if (numbered.length >= 6) return numbered.filter((s) => s.length > 25)
  // Stil 3: Autor-Jahr (ACL/APA): neuer Eintrag beginnt nach ". " mit Namensliste, kurz darauf folgt eine Jahreszahl
  return sec
    .split(/(?<=[.)])\s+(?!(?:In|Proceedings|Proc|Advances|Journal|Transactions|Conference|International|Annual|arXiv|IEEE|ACM)\b)(?=[A-Z][\p{L}'’-]+(?:,\s|\s[A-Z][\p{L}'’.-]*[\s,])[^]{0,260}?\(?(?:19|20)\d{2}[a-z]?\)?[.,])/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 25 && s.length < 1200)
}

export function parseEntry(raw: string): Reference {
  const clean = raw.replace(/\s+/g, ' ').trim()
  // IDs entfernen, damit z.B. arXiv:2002.05709 nicht als Jahr 2002 erkannt wird
  const noIds = clean.replace(/\b10\.\d{4,9}\/\S+/g, ' ').replace(/arxiv[:\s]*(?:abs\/)?\d{4}\.\d{4,5}(v\d+)?/gi, ' ')
  const year = noIds.match(/\b(19[5-9]\d|20[0-4]\d)[a-z]?\b/)?.[1] ?? ''
  const doi = clean.match(/\b10\.\d{4,9}\/[^\s,;]+[^\s,;.)]/i)?.[0] ?? ''
  const arxiv = clean.match(/arxiv[:\s]*(?:abs\/)?(\d{4}\.\d{4,5})/i)?.[1] ?? ''
  let title =
    clean.match(/[“"]([^”"]{10,250}?)[,.]?[”"]/)?.[1] ??
    clean.match(/\b(?:19|20)\d{2}[a-z]?\)?[.,]\s+([A-Z][^.?!]{8,250}[?!]?)/)?.[1] ??
    ''
  if (!title) {
    // "A. Vaswani, N. Shazeer, … Attention is all you need. In …" → Satz nach der Autorenliste
    const sentences = clean.split(/(?<=[a-z0-9)\]])[.?!]\s+(?=[A-Z])/)
    title = sentences.find((s, i) => i > 0 && s.length > 12 && !/^(In|Proc|Proceedings|arXiv|Journal|IEEE|ACM|pp?\.|Vol)\b/.test(s)) ?? ''
  }
  const fa = clean.match(/^([A-Z][\p{L}'’-]+),/u)?.[1] ?? clean.match(/^(?:[A-Z]\.\s?)+([A-Z][\p{L}'’-]+)/u)?.[1] ?? clean.match(/^[A-Z][\p{L}'’-]+\s([A-Z][\p{L}'’-]+)/u)?.[1] ?? ''
  title = title
    .replace(/\.?\s*(arxiv|CoRR|abs\/|https?:|doi:).*$/i, '')
    .replace(/\.\s+(In|Proceedings|Proc)\b.*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,;:]$/, '')
  return { raw: clean.slice(0, 400), title, year, firstAuthor: fa, doi, arxiv, key: titleKey(title), matchedPaperId: null }
}

type Lib = { id: string; key: string; doi: string; arxiv: string }
const library = (): Lib[] =>
  store.all('papers').map((x) => {
    const p = normalizePaper(x as unknown as Paper)
    return { id: p.id, key: titleKey(p.title), doi: p.source.doi.toLowerCase(), arxiv: p.source.arxiv }
  })

const cache = new Map<string, { sig: string; refs: Reference[]; cites: string[] }>()

/** Einträge + welche Bibliotheks-Papers zitiert werden (gecacht, solange sich Text/Bibliothek nicht ändern). */
export function analyze(paperId: string) {
  const pages = (store.where('texts', 'paperId', [paperId]) as unknown as PageText[]).sort((a, b) => a.page - b.page).map((t) => t.text)
  const lib = library()
  const sig = `${pages.length}:${pages.reduce((s, p) => s + p.length, 0)}:${lib.map((l) => l.key).join('|').length}`
  const hit = cache.get(paperId)
  if (hit && hit.sig === sig) return hit
  const sec = referenceSection(pages)
  const secKey = titleKey(sec).replace(/\s+/g, ' ')
  const refs = sec ? splitEntries(sec).map(parseEntry).filter((r) => r.title.length > 8 || r.doi || r.arxiv) : []
  const cites = new Set<string>()
  for (const l of lib) {
    if (l.id === paperId) continue
    const inSection = l.key.length >= 20 && secKey.includes(l.key.slice(0, 60))
    const entry = refs.find(
      (r) =>
        (l.doi && r.doi.toLowerCase() === l.doi) ||
        (l.arxiv && r.arxiv === l.arxiv) ||
        (l.key.length >= 15 && r.key.length >= 15 && (r.key.startsWith(l.key.slice(0, 40)) || l.key.startsWith(r.key.slice(0, 40)))),
    )
    if (entry) entry.matchedPaperId = l.id
    if (entry || inSection) cites.add(l.id)
  }
  const res = { sig, refs, cites: [...cites] }
  cache.set(paperId, res)
  return res
}

export const referencesFor = (paperId: string) => analyze(paperId).refs

/** Werke, die ≥ 2 Papers des Projekts zitieren, die aber nicht in der Bibliothek sind. */
export function missingReferences(projectId: string, minCount = 2) {
  const ps = store.where('papers', 'projectId', [projectId]).map((p) => p.id as string)
  const groups = new Map<string, { ref: Reference; count: number; citedBy: string[] }>()
  for (const pid of ps) {
    const seen = new Set<string>()
    for (const r of analyze(pid).refs) {
      if (r.matchedPaperId) continue
      const k = r.doi ? 'doi:' + r.doi.toLowerCase() : r.arxiv ? 'ax:' + r.arxiv : r.key.slice(0, 50)
      if (k.length < 15 || seen.has(k)) continue
      seen.add(k)
      const g = groups.get(k) ?? { ref: r, count: 0, citedBy: [] }
      g.count++
      g.citedBy.push(pid)
      if (!g.ref.doi && r.doi) g.ref = r
      groups.set(k, g)
    }
  }
  return [...groups.values()].filter((g) => g.count >= minCount).sort((a, b) => b.count - a.count)
}

/** Vorschläge: A zitiert B (beide im Projekt), aber es gibt noch keinen Bezug A → B. */
export function suggestedLinks(projectId: string) {
  const ps = store.where('papers', 'projectId', [projectId]).map((p) => p.id as string)
  const inProject = new Set(ps)
  const links = store.all('links') as unknown as PaperLink[]
  const out: { from: string; to: string }[] = []
  for (const pid of ps)
    for (const to of analyze(pid).cites)
      if (inProject.has(to) && !links.some((l) => l.from === pid && l.to === to)) out.push({ from: pid, to })
  return out
}
