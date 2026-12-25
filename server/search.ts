import type { Annotation, PageText } from '../src/model.ts'
import * as store from './store.ts'

/**
 * Intelligente Volltextsuche – ohne KI-Modell, läuft auf jedem Rechner in Millisekunden.
 *  - Ranking nach Relevanz (BM25, wie klassische Suchmaschinen)
 *  - Wortformen (leichter Stemmer für Deutsch + Englisch): „Angriffe“ findet „Angriff“, „attacks“ → „attack“
 *  - Tippfehler-tolerant: unbekannte Wörter werden auf ähnliche Wörter im Bestand erweitert
 *  - Operatoren: "exakte Phrase", -ausschließen, ODER/OR, präfix*
 *  - „Ähnliche Papers“ über charakteristische Begriffe (TF-IDF + Kosinus)
 */

const STOP = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have how however i if in into is it its may more most no not of on or our such than that the their them then there these they this those through to under using was we were what when where which while who will with within would also both each other only same some very via between than ' +
    'aber alle als am an auch auf aus bei bis da damit dann das dass dem den der des die dies diese dieser doch durch ein eine einem einen einer eines er es für hat haben ich ihr im in ist ja kann kein mit nach nicht noch nur oder sich sie sind so über um und uns unter vom von vor war wie wir wird werden zu zum zur'
  ).split(/\s+/),
)

const fold = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()

/** Leichter Stemmer (Deutsch + Englisch): Endungen kürzen, damit Wortformen zusammenfinden. */
export function stem(w: string): string {
  if (w.length <= 3 || /\d/.test(w)) return w
  let s = w
  if (s.endsWith('ies') && s.length > 5) s = s.slice(0, -3) + 'y'
  else if (/(?:ational)$/.test(s)) s = s.slice(0, -5) + 'e'
  for (const suf of ['ungen', 'ingly', 'ations', 'ation', 'izing', 'ings', 'ing', 'ungs', 'ung', 'heiten', 'heit', 'keiten', 'keit', 'ness', 'ments', 'ment', 'ions', 'ion', 'ers', 'er', 'ed', 'es', 'en', 'ly', 'e', 's']) {
    if (s.endsWith(suf) && s.length - suf.length >= 4) {
      if (suf === 's' && /(ss|us|is)$/.test(s)) break // class, status, analysis
      s = s.slice(0, -suf.length)
      break
    }
  }
  return s
}

const TOKEN = /[\p{L}\p{N}]+/gu
export const tokens = (text: string) => (fold(text).match(TOKEN) ?? []).filter((t) => t.length > 1 && !STOP.has(t))

/* ---------------- Index (im Speicher, pro Paper gecacht) ---------------- */

interface PageIdx {
  paperId: string
  page: number
  text: string
  tf: Map<string, number>
  len: number
}
const cache = new Map<string, { sig: string; pages: PageIdx[] }>()

function pagesOf(paperId: string): PageIdx[] {
  const texts = (store.where('texts', 'paperId', [paperId]) as unknown as PageText[]).sort((a, b) => a.page - b.page)
  const sig = `${texts.length}:${texts.reduce((s, t) => s + t.text.length, 0)}`
  const hit = cache.get(paperId)
  if (hit && hit.sig === sig) return hit.pages
  const pages = texts.map((t) => {
    const tf = new Map<string, number>()
    const toks = tokens(t.text)
    for (const tok of toks) {
      const st = stem(tok)
      tf.set(st, (tf.get(st) ?? 0) + 1)
    }
    return { paperId, page: t.page, text: t.text, tf, len: toks.length }
  })
  cache.set(paperId, { sig, pages })
  return pages
}

/* ---------------- Anfrage verstehen ---------------- */

interface Clause {
  alts: string[][] // ODER-Alternativen, jede = Liste von Stämmen (Phrase → mehrere)
  phrase?: string // exakte Phrase (normalisiert)
  prefix?: boolean
  raw: string
}
interface Parsed {
  must: Clause[]
  not: string[]
  notPrefix: string[]
}

export function parseQuery(q: string): Parsed {
  const must: Clause[] = []
  const not: string[] = []
  const notPrefix: string[] = []
  const parts = q.match(/-?"[^"]+"|\S+/g) ?? []
  let orNext = false
  for (const part of parts) {
    if (/^(oder|or|\|)$/i.test(part)) {
      orNext = true
      continue
    }
    const neg = part.startsWith('-') && part.length > 1
    const body = neg ? part.slice(1) : part
    const isPhrase = body.startsWith('"')
    const text = body.replace(/"/g, '')
    const toks = tokens(text)
    if (!toks.length) continue
    if (neg) {
      if (body.endsWith('*')) notPrefix.push(...toks.map((t) => t.replace(/\*$/, '')))
      else not.push(...toks.map(stem))
      continue
    }
    const clause: Clause = {
      alts: [isPhrase ? toks.map(stem) : [stem(toks[0].replace(/\*$/, ''))]],
      phrase: isPhrase ? fold(text).replace(/\s+/g, ' ').trim() : undefined,
      prefix: !isPhrase && body.endsWith('*'),
      raw: text,
    }
    if (!isPhrase && toks.length > 1) {
      // "privacy-preserving" o.ä. → mehrere Begriffe, die alle vorkommen sollen
      for (const t of toks) must.push({ alts: [[stem(t)]], raw: t })
      continue
    }
    if (orNext && must.length) must[must.length - 1].alts.push(...clause.alts)
    else must.push(clause)
    orNext = false
  }
  return { must, not, notPrefix }
}

/** Levenshtein-Distanz mit Abbruch (für Tippfehler). */
function lev(a: string, b: string, max: number) {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      best = Math.min(best, cur[j])
    }
    if (best > max) return max + 1
    prev = cur
  }
  return prev[b.length]
}

/* ---------------- Suche ---------------- */

export interface Segment {
  t: string
  hit?: boolean
}
export interface PageHit {
  page: number
  score: number
  snippets: Segment[][]
}
export interface PaperHit {
  paperId: string
  score: number
  hits: number
  pages: PageHit[]
}
export interface SearchResult {
  results: PaperHit[]
  corrections: Record<string, string[]> // Tippfehler-Korrekturen: Eingabe → gefundene Wörter
  mode: 'alle' | 'einige'
  notes: { annotationId: string; paperId: string; page: number; text: string; comment: string }[]
}

export function search(q: string, paperIds: string[]): SearchResult {
  const parsed = parseQuery(q)
  const pages = paperIds.flatMap(pagesOf)
  const N = pages.length || 1
  const avgLen = pages.reduce((s, p) => s + p.len, 0) / N || 1
  const vocab = new Map<string, number>() // Stamm → Dokumenthäufigkeit (Seiten)
  for (const p of pages) for (const k of p.tf.keys()) vocab.set(k, (vocab.get(k) ?? 0) + 1)

  // Präfixe und Tippfehler auf echte Stämme im Bestand erweitern
  const corrections: Record<string, string[]> = {}
  for (const c of parsed.must) {
    c.alts = c.alts.flatMap((alt) => {
      if (alt.length > 1) return [alt]
      const s = alt[0]
      if (c.prefix) {
        const ex = [...vocab.keys()].filter((v) => v.startsWith(s)).slice(0, 30)
        return ex.length ? ex.map((e) => [e]) : [alt]
      }
      if (vocab.has(s) || s.length < 5) return [alt]
      const max = s.length >= 9 ? 2 : 1
      const near = [...vocab.entries()].filter(([v]) => lev(s, v, max) <= max).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([v]) => v)
      if (near.length) corrections[c.raw] = near
      return near.length ? near.map((n) => [n]) : [alt]
    })
  }

  const idf = (t: string) => {
    const df = vocab.get(t) ?? 0
    return Math.log(1 + (N - df + 0.5) / (df + 0.5))
  }
  const bm25 = (p: PageIdx, t: string) => {
    const f = p.tf.get(t) ?? 0
    if (!f) return 0
    return (idf(t) * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * p.len) / avgLen))
  }
  const folded = new Map<PageIdx, string>()
  const ft = (p: PageIdx) => {
    let f = folded.get(p)
    if (!f) folded.set(p, (f = fold(p.text).replace(/[-­]\s+/g, '').replace(/\s+/g, ' ')))
    return f
  }
  const clauseScore = (p: PageIdx, c: Clause) => {
    if (c.phrase) return ft(p).includes(c.phrase) ? c.alts[0].reduce((s, t) => s + bm25(p, t), 0) * 1.5 + 1 : 0
    return Math.max(0, ...c.alts.map((alt) => alt.reduce((s, t) => s + bm25(p, t), 0)))
  }

  const run = (requireAll: boolean) => {
    const scored: { p: PageIdx; score: number }[] = []
    for (const p of pages) {
      if (parsed.not.some((t) => p.tf.has(t))) continue
      if (parsed.notPrefix.length && [...p.tf.keys()].some((k) => parsed.notPrefix.some((n) => k.startsWith(n)))) continue
      const parts = parsed.must.map((c) => clauseScore(p, c))
      if (!parts.length) continue
      if (requireAll ? parts.some((x) => x === 0) : parts.every((x) => x === 0)) continue
      scored.push({ p, score: parts.reduce((a, b) => a + b, 0) })
    }
    return scored
  }
  let mode: 'alle' | 'einige' = 'alle'
  let scored = run(true)
  if (!scored.length && parsed.must.length > 1) {
    scored = run(false)
    mode = 'einige'
  }

  // Treffer-Stämme für die Hervorhebung
  const hitStems = new Set(parsed.must.flatMap((c) => c.alts.flat()))
  const byPaper = new Map<string, PaperHit>()
  for (const { p, score } of scored.sort((a, b) => b.score - a.score)) {
    const h = byPaper.get(p.paperId) ?? { paperId: p.paperId, score: 0, hits: 0, pages: [] }
    h.score += score * (h.pages.length ? 0.5 : 1) // weitere Seiten zählen weniger
    h.hits += [...hitStems].reduce((s, t) => s + (p.tf.get(t) ?? 0), 0)
    if (h.pages.length < 12) h.pages.push({ page: p.page, score, snippets: snippets(p.text, hitStems, parsed.must.find((c) => c.phrase)?.phrase) })
    byPaper.set(p.paperId, h)
  }
  const results = [...byPaper.values()].sort((a, b) => b.score - a.score)

  // Auch in eigenen Markierungen & Notizen suchen
  const notes: SearchResult['notes'] = []
  const annos = store.where('annotations', 'paperId', paperIds) as unknown as Annotation[]
  for (const a of annos) {
    if (a.type === 'ink') continue
    const toks = new Set(tokens(`${a.text ?? ''} ${a.comment ?? ''} ${a.caption ?? ''}`).map(stem))
    const ok = parsed.must.length && parsed.must.every((c) => c.alts.some((alt) => alt.every((t) => toks.has(t)))) && !parsed.not.some((t) => toks.has(t))
    if (ok) notes.push({ annotationId: a.id, paperId: a.paperId, page: a.page, text: a.text ?? a.caption ?? '', comment: a.comment ?? '' })
  }
  return { results, corrections, mode, notes: notes.slice(0, 50) }
}

/** Bis zu 3 Textausschnitte mit hervorgehobenen Treffern (dichteste Stellen zuerst). */
function snippets(text: string, stems: Set<string>, phrase?: string): Segment[][] {
  const hits: { from: number; to: number }[] = []
  for (const m of text.matchAll(TOKEN)) {
    if (stems.has(stem(fold(m[0])))) hits.push({ from: m.index!, to: m.index! + m[0].length })
  }
  if (phrase) {
    const low = fold(text)
    let i = low.indexOf(phrase)
    while (i !== -1 && hits.length < 200) {
      hits.push({ from: i, to: i + phrase.length })
      i = low.indexOf(phrase, i + phrase.length)
    }
    hits.sort((a, b) => a.from - b.from)
  }
  if (!hits.length) return [[{ t: text.slice(0, 220) + (text.length > 220 ? ' …' : '') }]]
  const windows: { from: number; to: number; n: number }[] = []
  for (const h of hits) {
    const from = Math.max(0, h.from - 90)
    const to = Math.min(text.length, h.to + 130)
    const n = hits.filter((x) => x.from >= from && x.to <= to).length
    windows.push({ from, to, n })
  }
  windows.sort((a, b) => b.n - a.n)
  const chosen: { from: number; to: number }[] = []
  for (const w of windows) {
    if (chosen.some((c) => w.from < c.to && w.to > c.from)) continue
    chosen.push(w)
    if (chosen.length === 3) break
  }
  return chosen
    .sort((a, b) => a.from - b.from)
    .map((w) => {
      const segs: Segment[] = []
      let pos = w.from
      for (const h of hits.filter((x) => x.from >= w.from && x.to <= w.to)) {
        if (h.from < pos) continue
        if (h.from > pos) segs.push({ t: text.slice(pos, h.from) })
        segs.push({ t: text.slice(h.from, h.to), hit: true })
        pos = h.to
      }
      segs.push({ t: text.slice(pos, w.to) })
      if (w.from > 0) segs[0].t = '…' + segs[0].t.replace(/^\S*\s/, '')
      if (w.to < text.length) segs[segs.length - 1].t = segs[segs.length - 1].t.replace(/\s\S*$/, '') + ' …'
      return segs
    })
}

/* ---------------- Ähnliche Papers ---------------- */

/** Charakteristische Begriffe je Paper (TF-IDF über die Bibliothek) und Kosinus-Ähnlichkeit. */
export function similarPapers(paperId: string, candidates: string[], limit = 6) {
  const ids = [...new Set([paperId, ...candidates])]
  const docs = new Map<string, Map<string, number>>()
  const df = new Map<string, number>()
  for (const id of ids) {
    const tf = new Map<string, number>()
    for (const p of pagesOf(id)) for (const [k, v] of p.tf) if (k.length > 3 && !/^\d+$/.test(k)) tf.set(k, (tf.get(k) ?? 0) + v)
    if (!tf.size) continue
    docs.set(id, tf)
    for (const k of tf.keys()) df.set(k, (df.get(k) ?? 0) + 1)
  }
  const N = docs.size
  const vec = (tf: Map<string, number>) => {
    const v = new Map<string, number>()
    for (const [k, f] of tf) {
      const d = df.get(k) ?? 1
      if (d === N && N > 2) continue // in allen Papers → nicht charakteristisch
      v.set(k, (1 + Math.log(f)) * Math.log(1 + N / d))
    }
    // nur die 300 stärksten Begriffe – macht den Vergleich robust und schnell
    const top = [...v.entries()].sort((a, b) => b[1] - a[1]).slice(0, 300)
    const norm = Math.hypot(...top.map(([, x]) => x)) || 1
    return new Map(top.map(([k, x]) => [k, x / norm]))
  }
  const me = docs.get(paperId)
  if (!me) return []
  const mv = vec(me)
  const out: { paperId: string; score: number; shared: string[] }[] = []
  for (const [id, tf] of docs) {
    if (id === paperId) continue
    const ov = vec(tf)
    let s = 0
    const shared: [string, number][] = []
    for (const [k, x] of mv) {
      const y = ov.get(k)
      if (y) {
        s += x * y
        shared.push([k, x * y])
      }
    }
    if (s > 0.02) out.push({ paperId: id, score: s, shared: shared.sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k) })
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit)
}
