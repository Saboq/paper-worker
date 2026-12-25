import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { relative, resolve } from 'node:path'

/**
 * Minimaler SyncTeX-Parser (Quelltext ↔ PDF-Position), damit kein externes `synctex`-Programm nötig ist.
 * Format: https://github.com/jlaurens/synctex – Datensätze wie  h<tag>,<line>:<x>,<y>:<W>,<H>,<D>
 * Koordinaten in TeX-Punkten (sp) × Unit; Umrechnung in PDF-Punkte (bp): sp / 65781.76.
 */
interface Rec {
  tag: number
  line: number
  page: number
  x: number // bp, von links
  y: number // bp, Grundlinie von oben
  w: number
  h: number
  d: number
}
export interface SyncData {
  inputs: Map<number, string> // tag → Pfad relativ zum Projekt
  records: Rec[]
}

const cache = new Map<string, { mtime: number; data: SyncData }>()

export function loadSynctex(file: string, projectDir: string, mtime: number): SyncData {
  const hit = cache.get(file)
  if (hit && hit.mtime === mtime) return hit.data
  const raw = readFileSync(file)
  const text = (file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8')
  const inputs = new Map<number, string>()
  const records: Rec[] = []
  let unit = 1
  let mag = 1000
  let xoff = 0
  let yoff = 0
  let page = 0
  const toBp = (v: number) => (v * unit * (mag / 1000)) / 65781.76
  for (const line of text.split('\n')) {
    if (line.startsWith('Input:')) {
      const m = /^Input:(\d+):(.*)$/.exec(line)
      if (m) inputs.set(Number(m[1]), relative(projectDir, resolve(projectDir, m[2])).replace(/^(\.\/)+/, ''))
      continue
    }
    if (line.startsWith('Unit:')) unit = Number(line.slice(5)) || 1
    else if (line.startsWith('Magnification:')) mag = Number(line.slice(14)) || 1000
    else if (line.startsWith('X Offset:')) xoff = Number(line.slice(9)) || 0
    else if (line.startsWith('Y Offset:')) yoff = Number(line.slice(9)) || 0
    const c = line[0]
    if (c === '{') {
      page = Number(line.slice(1))
      continue
    }
    if (!'[(hvxkg$'.includes(c) || !line.length) continue
    const m = /^.(\d+),(\d+)(?:,\d+)?:(-?\d+),(-?\d+)(?::(-?\d+),(-?\d+),(-?\d+))?/.exec(line)
    if (!m) continue
    records.push({
      tag: Number(m[1]),
      line: Number(m[2]),
      page,
      x: toBp(Number(m[3]) + xoff),
      y: toBp(Number(m[4]) + yoff),
      w: m[5] ? toBp(Number(m[5])) : 0,
      h: m[6] ? toBp(Number(m[6])) : 0,
      d: m[7] ? toBp(Number(m[7])) : 0,
    })
  }
  const data = { inputs, records }
  cache.set(file, { mtime, data })
  return data
}

/** Quelltext → PDF: Seite und Rechteck der Zeile (nächstliegende Zeile, falls genau diese keine Box hat). */
export function forward(s: SyncData, file: string, line: number) {
  const tags = [...s.inputs].filter(([, p]) => p === file).map(([t]) => t)
  const cand = s.records.filter((r) => tags.includes(r.tag) && r.page > 0)
  if (!cand.length) return null
  let best = Infinity
  for (const r of cand) best = Math.min(best, Math.abs(r.line - line))
  const hits = cand.filter((r) => Math.abs(r.line - line) === best)
  const page = hits[0].page
  const onPage = hits.filter((r) => r.page === page)
  const x1 = Math.min(...onPage.map((r) => r.x))
  const x2 = Math.max(...onPage.map((r) => r.x + r.w))
  const y1 = Math.min(...onPage.map((r) => r.y - (r.h || 10)))
  const y2 = Math.max(...onPage.map((r) => r.y + r.d))
  return { page, x: x1, y: y1, w: Math.max(20, x2 - x1), h: Math.max(10, y2 - y1), line: hits[0].line }
}

/** PDF → Quelltext: nächstgelegener Datensatz auf der Seite (Punkt in bp, von oben links). */
export function inverse(s: SyncData, page: number, x: number, y: number) {
  let best: Rec | null = null
  let bestD = Infinity
  for (const r of s.records) {
    if (r.page !== page || !r.line) continue
    const inside = r.w > 0 && x >= r.x && x <= r.x + r.w && y >= r.y - r.h && y <= r.y + r.d
    const dx = r.w > 0 ? Math.max(0, r.x - x, x - (r.x + r.w)) : Math.abs(r.x - x)
    const dy = Math.max(0, r.y - (r.h || 8) - y, y - (r.y + r.d))
    // Zeilen (y) sind wichtiger als Spalten; Boxen mit Inhalt bevorzugen
    const d = inside ? -1 / (r.w * (r.h + r.d) + 1) : dy * 3 + dx
    if (d < bestD) {
      bestD = d
      best = r
    }
  }
  if (!best) return null
  return { file: s.inputs.get(best.tag) ?? '', line: best.line }
}
