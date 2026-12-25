import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import dagre from '@dagrejs/dagre'
import { createCanvas, GlobalFonts, loadImage, PDFDocument, type SKRSContext2D } from '@napi-rs/canvas'
import { t } from '../src/lang.ts'

/**
 * Grafiken aus einer kompakten Beschreibung: Ablauf, Baum/Mindmap, Zeitstrahl, Diagramm, Tabelle, Stufen.
 * Jede Art wird zuerst in dieselbe Zwischenform (Kästen, Linien, Texte) gelegt; daraus entstehen SVG für die App,
 * draw.io-XML zum Weiterbearbeiten, PNG für Agenten und ein Vektor-PDF für LaTeX.
 */

const FONT_DIR = join(dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'))), 'standard_fonts')
export const FONT = 'Paper Sans'
for (const f of ['Regular', 'Bold']) GlobalFonts.registerFromPath(join(FONT_DIR, `LiberationSans-${f}.ttf`), FONT)

export const COLOR_KEYS = ['gray', 'blue', 'green', 'yellow', 'violet', 'red'] as const
export type GColor = (typeof COLOR_KEYS)[number]
const COLOR: Record<GColor, { fill: string; line: string }> = {
  gray: { fill: '#f4f3ef', line: '#a39f93' },
  blue: { fill: '#e8f0fa', line: '#5b84b8' },
  green: { fill: '#e9f3e8', line: '#6a9e63' },
  yellow: { fill: '#fbf1d8', line: '#c0932f' },
  violet: { fill: '#f1eaf6', line: '#8e6ba6' },
  red: { fill: '#faeae6', line: '#c0614c' },
}
const SERIES: GColor[] = ['blue', 'yellow', 'green', 'violet', 'red', 'gray']
const INK = '#1f1e1b'
const INK_2 = '#6b675d'
const HAIR = '#dcd9d0'

export type Spec =
  | { kind: 'flow'; direction?: 'right' | 'down'; nodes: { id: string; label: string; detail?: string; color?: GColor; group?: string }[]; edges: { from: string; to: string; label?: string; dashed?: boolean }[]; groups?: { id: string; label: string }[] }
  | { kind: 'tree'; layout?: 'right' | 'down' | 'mindmap'; nodes: { id: string; label: string; detail?: string; parent?: string; color?: GColor }[] }
  | { kind: 'timeline'; events: { date: string; label: string; detail?: string; color?: GColor }[] }
  | { kind: 'chart'; type: 'bar' | 'line' | 'scatter'; xLabel?: string; yLabel?: string; categories?: string[]; series: { name: string; values?: (number | null)[]; points?: { x: number; y: number; label?: string }[] }[] }
  | { kind: 'table'; columns: string[]; rows: { label: string; cells: (string | number | boolean | null)[] }[] }
  | { kind: 'stages'; stages: { title: string; items: string[]; color?: GColor }[] }
  | { kind: 'svg'; svg: string }
  | { kind: 'drawio'; xml: string }

/* ---------------- Zwischenform ---------------- */

interface Line {
  text: string
  size: number
  bold?: boolean
  color?: string
}
type Pt = [number, number]
type Prim =
  | { p: 'box'; id?: string; x: number; y: number; w: number; h: number; lines: Line[]; fill?: string; stroke?: string; dash?: boolean; r?: number; align?: 'left' | 'center'; top?: boolean }
  | { p: 'path'; pts: Pt[]; from?: string; to?: string; color?: string; width?: number; dash?: boolean; arrow?: boolean }
  | { p: 'text'; x: number; y: number; line: Line; align?: 'left' | 'center' | 'right'; rotate?: boolean; halo?: boolean }
  | { p: 'dot'; x: number; y: number; r: number; fill: string }
export interface Scene {
  w: number
  h: number
  items: Prim[]
}

const ruler = createCanvas(8, 8).getContext('2d')
const fontOf = (size: number, bold?: boolean) => `${bold ? 'bold ' : ''}${size}px "${FONT}"`
function measure(text: string, size: number, bold?: boolean) {
  ruler.font = fontOf(size, bold)
  return ruler.measureText(text).width
}
/** Umbruch nach gemessener Breite; überlange Wörter werden geteilt. */
function wrap(text: string, max: number, size: number, bold?: boolean): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (let word of para.trim().split(/\s+/)) {
      if (line && measure(`${line} ${word}`, size, bold) > max) {
        out.push(line)
        line = ''
      }
      while (measure(word, size, bold) > max && word.length > 1) {
        let n = word.length - 1
        while (n > 1 && measure(word.slice(0, n), size, bold) > max) n--
        out.push(word.slice(0, n))
        word = word.slice(n)
      }
      line = line ? `${line} ${word}` : word
    }
    out.push(line)
  }
  return out.filter((l, i, a) => l || a.length === 1)
}
const LH = 1.32
const heightOf = (lines: Line[]) => lines.reduce((h, l) => h + l.size * LH, 0)
const widthOf = (lines: Line[]) => Math.max(0, ...lines.map((l) => measure(l.text, l.size, l.bold)))
const labelLines = (label: string, detail: string | undefined, max: number, size = 13): Line[] => [
  ...wrap(label, max, size, true).map((text) => ({ text, size, bold: true })),
  ...(detail ? wrap(detail, max, size - 2).map((text) => ({ text, size: size - 2, color: INK_2 })) : []),
]

const PAD = 24
const need = (ok: unknown, de: string, en: string) => {
  if (!ok) throw new Error(t(de, en))
}

/* ---------------- Layouts ---------------- */

function flow(s: Extract<Spec, { kind: 'flow' }>): Scene {
  const ids = new Set(s.nodes.map((n) => n.id))
  need(ids.size === s.nodes.length, 'Jeder Knoten braucht eine eigene id.', 'Every node needs its own id.')
  for (const e of s.edges) need(ids.has(e.from) && ids.has(e.to), `Kante ${e.from} → ${e.to}: Knoten fehlt.`, `Edge ${e.from} → ${e.to}: node is missing.`)
  const groups = s.groups ?? []
  for (const n of s.nodes) need(!n.group || groups.some((g) => g.id === n.group), `Gruppe ${n.group} fehlt in groups.`, `Group ${n.group} is missing in groups.`)
  need(!groups.some((g) => ids.has(g.id)), 'Gruppen und Knoten dürfen nicht dieselbe id haben.', 'Groups and nodes must not share an id.')

  const g = new dagre.graphlib.Graph({ compound: true, multigraph: true })
  g.setGraph({ rankdir: s.direction === 'down' ? 'TB' : 'LR', nodesep: 26, ranksep: 58, edgesep: 14, marginx: PAD, marginy: PAD + (groups.length ? 14 : 0) })
  g.setDefaultEdgeLabel(() => ({}))
  const lines = new Map<string, Line[]>()
  for (const n of s.nodes) {
    const l = labelLines(n.label, n.detail, 170)
    lines.set(n.id, l)
    g.setNode(n.id, { width: Math.max(84, widthOf(l) + 28), height: heightOf(l) + 22 })
  }
  const used = groups.filter((x) => s.nodes.some((n) => n.group === x.id))
  for (const x of used) g.setNode(x.id, {})
  for (const n of s.nodes) if (n.group) g.setParent(n.id, n.group)
  s.edges.forEach((e, i) => g.setEdge(e.from, e.to, e.label ? { width: measure(e.label, 11) + 10, height: 16, labelpos: 'c' } : {}, String(i)))
  dagre.layout(g)

  const items: Prim[] = []
  for (const x of used) {
    const b = g.node(x.id) as { x: number; y: number; width: number; height: number }
    const [gx, gy] = [b.x - b.width / 2 - 6, b.y - b.height / 2 - 18]
    items.push({ p: 'box', id: x.id, x: gx, y: gy, w: Math.max(b.width + 12, measure(x.label, 11, true) + 20), h: b.height + 24, lines: [{ text: x.label, size: 11, bold: true, color: INK_2 }], stroke: '#c9c5b9', dash: true, r: 12, align: 'left', top: true })
  }
  const labels: Prim[] = []
  s.edges.forEach((e, i) => {
    const d = g.edge(e.from, e.to, String(i)) as { points: { x: number; y: number }[]; x?: number; y?: number }
    items.push({ p: 'path', pts: d.points.map((q): Pt => [q.x, q.y]), from: e.from, to: e.to, dash: e.dashed, arrow: true })
    if (e.label && d.x !== undefined && d.y !== undefined) labels.push({ p: 'text', x: d.x, y: d.y, line: { text: e.label, size: 11, color: INK_2 }, align: 'center', halo: true })
  })
  for (const n of s.nodes) {
    const b = g.node(n.id) as { x: number; y: number; width: number; height: number }
    const c = COLOR[n.color ?? 'gray']
    items.push({ p: 'box', id: n.id, x: b.x - b.width / 2, y: b.y - b.height / 2, w: b.width, h: b.height, lines: lines.get(n.id)!, fill: c.fill, stroke: c.line, r: 9 })
  }
  return fit([...items, ...labels])
}

function tree(s: Extract<Spec, { kind: 'tree' }>): Scene {
  type N = (typeof s.nodes)[number] & { kids: N[]; lines: Line[]; w: number; h: number; depth: number; x: number; y: number }
  const by = new Map<string, N>()
  const max = s.layout === 'down' ? 130 : 190
  for (const n of s.nodes) {
    need(!by.has(n.id), `Die id ${n.id} kommt doppelt vor.`, `The id ${n.id} occurs twice.`)
    const lines = labelLines(n.label, n.detail, max)
    by.set(n.id, { ...n, kids: [], lines, w: widthOf(lines) + 24, h: heightOf(lines) + 16, depth: 0, x: 0, y: 0 })
  }
  const roots: N[] = []
  for (const n of by.values()) {
    if (!n.parent) roots.push(n)
    else {
      need(by.has(n.parent), `Der Elternknoten ${n.parent} fehlt.`, `The parent ${n.parent} is missing.`)
      by.get(n.parent)!.kids.push(n)
    }
  }
  let seen = 0
  const mark = (n: N, depth: number, color?: GColor) => {
    seen++
    n.depth = depth
    n.color ??= color ?? 'gray'
    n.kids.forEach((k, i) => mark(k, depth + 1, k.color ?? (depth === 0 ? SERIES[i % 5] : n.color)))
  }
  roots.forEach((r) => mark(r, 0))
  need(roots.length && seen === by.size, 'Der Baum braucht eine Wurzel (Knoten ohne parent) und darf keinen Kreis enthalten.', 'The tree needs a root (a node without parent) and must not contain a cycle.')

  const items: Prim[] = []
  const down = s.layout === 'down'
  const cross = (n: N) => (down ? n.w : n.h)
  const main = (n: N) => (down ? n.h : n.w)
  /** Teilbaum ab Querposition c setzen; gibt die Position dahinter zurück. */
  const place = (n: N, c: number, levels: number[], sign: 1 | -1): number => {
    const gap = down ? 18 : 12
    let end = c
    for (const k of n.kids) end = place(k, end, levels, sign)
    const size = cross(n)
    let mid: number
    if (n.kids.length) {
      const first = n.kids[0]
      const last = n.kids[n.kids.length - 1]
      mid = down ? (first.x + last.x) / 2 : (first.y + last.y) / 2
      if (mid - size / 2 < c) {
        const shift = c - (mid - size / 2)
        const move = (k: N) => {
          if (down) k.x += shift
          else k.y += shift
          k.kids.forEach(move)
        }
        n.kids.forEach(move)
        mid += shift
        end += shift
      }
    } else mid = c + size / 2
    const m = levels[n.depth]
    if (down) (n.x = mid), (n.y = m + main(n) / 2)
    else (n.y = mid), (n.x = sign * (m + main(n) / 2))
    return Math.max(end, mid + size / 2 + gap)
  }
  const levelsOf = (list: N[]) => {
    const size: number[] = []
    const walk = (n: N) => {
      size[n.depth] = Math.max(size[n.depth] ?? 0, main(n))
      n.kids.forEach(walk)
    }
    list.forEach(walk)
    const at: number[] = []
    let m = 0
    size.forEach((v, d) => {
      at[d] = m
      m += v + (down ? 40 : 46)
    })
    return at
  }
  const all: N[] = []
  const collect = (n: N) => (all.push(n), n.kids.forEach(collect))
  roots.forEach(collect)

  if (s.layout === 'mindmap' && roots.length === 1 && roots[0].kids.length > 1) {
    const root = roots[0]
    const leaves = (n: N): number => (n.kids.length ? n.kids.reduce((a, k) => a + leaves(k), 0) : 1)
    const total = leaves(root)
    const right: N[] = []
    const left: N[] = []
    let sum = 0
    for (const k of root.kids) {
      ;(sum < total / 2 ? right : left).push(k)
      sum += leaves(k)
    }
    for (const [side, sign] of [[right, 1], [left, -1]] as const) {
      const levels = levelsOf([root, ...side.flatMap((n) => [n])])
      let c = 0
      for (const k of side) c = place(k, c, levels, sign)
      const mid = c / 2
      const move = (k: N) => {
        k.y -= mid
        k.x -= (sign * root.w) / 2
        k.kids.forEach(move)
      }
      side.forEach(move)
    }
    root.x = root.y = 0
  } else {
    const levels = levelsOf(roots)
    let c = 0
    for (const r of roots) c = place(r, c, levels, 1) + (down ? 14 : 10)
  }
  for (const n of all)
    for (const k of n.kids) {
      const line = COLOR[k.color ?? 'gray'].line
      if (down) {
        const y = (n.y + n.h / 2 + k.y - k.h / 2) / 2
        items.push({ p: 'path', pts: [[n.x, n.y + n.h / 2], [n.x, y], [k.x, y], [k.x, k.y - k.h / 2]], from: n.id, to: k.id, color: line })
      } else {
        const d = k.x > n.x ? 1 : -1
        const [a, b] = [n.x + (d * n.w) / 2, k.x - (d * k.w) / 2]
        items.push({ p: 'path', pts: [[a, n.y], [(a + b) / 2, n.y], [(a + b) / 2, k.y], [b, k.y]], from: n.id, to: k.id, color: line })
      }
    }
  for (const n of all) {
    const c = COLOR[n.color ?? 'gray']
    items.push({ p: 'box', id: n.id, x: n.x - n.w / 2, y: n.y - n.h / 2, w: n.w, h: n.h, lines: n.lines, fill: n.depth === 0 ? '#ffffff' : c.fill, stroke: c.line, r: 8 })
  }
  return fit(items)
}

function timeline(s: Extract<Spec, { kind: 'timeline' }>): Scene {
  const items: Prim[] = []
  if (s.events.length <= 6) {
    const col = 168
    const y = 34
    items.push({ p: 'path', pts: [[0, y], [s.events.length * col, y]], color: '#a39f93', width: 2 })
    s.events.forEach((e, i) => {
      const x = i * col + 8
      items.push({ p: 'dot', x, y, r: 6, fill: COLOR[e.color ?? 'blue'].line })
      items.push({ p: 'text', x: x - 6, y: 12, line: { text: e.date, size: 13, bold: true, color: COLOR[e.color ?? 'blue'].line } })
      const lines = labelLines(e.label, e.detail, col - 26)
      items.push({ p: 'box', x: x - 6, y: y + 14, w: col - 18, h: heightOf(lines) + 4, lines, align: 'left', top: true })
    })
  } else {
    const dateW = Math.max(...s.events.map((e) => measure(e.date, 13, true)))
    const x = dateW + 22
    let y = 10
    const dots: Prim[] = []
    s.events.forEach((e) => {
      const lines = labelLines(e.label, e.detail, 380)
      const c = COLOR[e.color ?? 'blue'].line
      items.push({ p: 'text', x: dateW, y, line: { text: e.date, size: 13, bold: true, color: c }, align: 'right' })
      dots.push({ p: 'dot', x, y, r: 6, fill: c })
      items.push({ p: 'box', x: x + 16, y: y - 9, w: 396, h: heightOf(lines) + 4, lines, align: 'left', top: true })
      y += Math.max(34, heightOf(lines) + 16)
    })
    items.unshift({ p: 'path', pts: [[x, 0], [x, y - 14]], color: '#a39f93', width: 2 })
    items.push(...dots)
  }
  return fit(items)
}

function niceTicks(min: number, max: number, n = 5): number[] {
  if (min === max) max = min + 1
  const raw = (max - min) / n
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= raw)!
  const out: number[] = []
  for (let v = Math.floor(min / step) * step; ; v += step) {
    out.push(Number(v.toPrecision(10)))
    if (v >= max - step * 1e-6) break
  }
  return out
}
const num = (v: number) => (Math.abs(v) >= 1e6 ? `${Number((v / 1e6).toPrecision(3))}M` : Math.abs(v) >= 1e4 ? `${Number((v / 1e3).toPrecision(3))}k` : String(v))

function chart(s: Extract<Spec, { kind: 'chart' }>): Scene {
  const items: Prim[] = []
  const scatter = s.type === 'scatter' || s.series.some((x) => x.points)
  const cats = s.categories ?? []
  if (scatter) need(s.series.every((x) => x.points?.length), 'Jede Reihe braucht points (x, y).', 'Every series needs points (x, y).')
  else need(cats.length && s.series.every((x) => x.values?.length === cats.length), 'Jede Reihe braucht genau so viele values wie categories.', 'Every series needs as many values as there are categories.')
  const ys = s.series.flatMap((x) => (scatter ? x.points!.map((q) => q.y) : x.values!.filter((v): v is number => v !== null)))
  need(ys.length, 'Es fehlen Werte.', 'There are no values.')
  const bars = !scatter && s.type === 'bar'
  const [lo, hi] = [Math.min(...ys), Math.max(...ys)]
  const yt = niceTicks(bars || (lo >= 0 && lo < hi * 0.4) ? Math.min(0, lo) : lo, bars ? Math.max(0, hi) : hi)
  const W = scatter ? 560 : Math.max(420, Math.min(1100, cats.length * Math.max(64, bars ? s.series.length * 26 + 28 : 0)))
  const H = 300
  const Y = (v: number) => H - ((v - yt[0]) / (yt[yt.length - 1] - yt[0])) * H
  for (const v of yt) {
    items.push({ p: 'path', pts: [[0, Y(v)], [W, Y(v)]], color: v === 0 || v === yt[0] ? '#a39f93' : HAIR, width: 1 })
    items.push({ p: 'text', x: -10, y: Y(v), line: { text: num(v), size: 11, color: INK_2 }, align: 'right' })
  }
  let bottom = H + 16
  if (scatter) {
    const xs = s.series.flatMap((x) => x.points!.map((q) => q.x))
    const xt = niceTicks(Math.min(...xs), Math.max(...xs))
    const X = (v: number) => ((v - xt[0]) / (xt[xt.length - 1] - xt[0])) * W
    for (const v of xt) items.push({ p: 'text', x: X(v), y: bottom, line: { text: num(v), size: 11, color: INK_2 }, align: 'center' })
    s.series.forEach((x, i) => {
      const c = COLOR[SERIES[i % SERIES.length]].line
      if (s.type === 'line') items.push({ p: 'path', pts: [...x.points!].sort((a, b) => a.x - b.x).map((q): Pt => [X(q.x), Y(q.y)]), color: c, width: 2.2 })
      for (const q of x.points!) {
        items.push({ p: 'dot', x: X(q.x), y: Y(q.y), r: 4.5, fill: c })
        if (q.label) items.push({ p: 'text', x: X(q.x), y: Y(q.y) - 13, line: { text: q.label, size: 11 }, align: 'center', halo: true })
      }
    })
  } else {
    const slot = W / cats.length
    let depth = 0
    cats.forEach((c, i) =>
      wrap(c, slot - 8, 11).forEach((l, k) => {
        depth = Math.max(depth, k)
        items.push({ p: 'text', x: (i + 0.5) * slot, y: bottom + k * 14, line: { text: l, size: 11, color: INK_2 }, align: 'center' })
      }),
    )
    bottom += depth * 14
    s.series.forEach((x, i) => {
      const c = COLOR[SERIES[i % SERIES.length]].line
      if (bars) {
        const bw = Math.min(46, (slot - 20) / s.series.length)
        x.values!.forEach((v, k) => {
          if (v === null) return
          const cx = (k + 0.5) * slot + (i - (s.series.length - 1) / 2) * bw
          items.push({ p: 'box', x: cx - bw / 2 + 1.5, y: Math.min(Y(v), Y(0)), w: bw - 3, h: Math.max(1, Math.abs(Y(v) - Y(0))), lines: [], fill: c, r: 2 })
          if (bw >= 24) items.push({ p: 'text', x: cx, y: Y(v) + (v < 0 ? 10 : -9), line: { text: num(v), size: 10.5 }, align: 'center', halo: true })
        })
      } else {
        let run: Pt[] = []
        const flush = () => (run.length > 1 && items.push({ p: 'path', pts: run, color: c, width: 2.2 }), (run = []))
        x.values!.forEach((v, k) => {
          if (v === null) return flush()
          run.push([(k + 0.5) * slot, Y(v)])
          items.push({ p: 'dot', x: (k + 0.5) * slot, y: Y(v), r: 4, fill: c })
        })
        flush()
      }
    })
  }
  if (s.xLabel) items.push({ p: 'text', x: W / 2, y: (bottom += 24), line: { text: s.xLabel, size: 12, bold: true }, align: 'center' })
  if (s.yLabel) items.push({ p: 'text', x: -14 - Math.max(...yt.map((v) => measure(num(v), 11))) - 14, y: H / 2, line: { text: s.yLabel, size: 12, bold: true }, align: 'center', rotate: true })
  if (s.series.length > 1) {
    let x = 0
    let y = -28
    s.series.forEach((r, i) => {
      const w = measure(r.name, 12) + 34
      if (x && x + w > W) (x = 0), (y -= 20)
      items.push({ p: 'dot', x: x + 6, y, r: 5, fill: COLOR[SERIES[i % SERIES.length]].line }, { p: 'text', x: x + 16, y, line: { text: r.name, size: 12 } })
      x += w
    })
  }
  return fit(items)
}

function table(s: Extract<Spec, { kind: 'table' }>): Scene {
  for (const r of s.rows) need(r.cells.length === s.columns.length, `Zeile „${r.label}“: ${r.cells.length} Zellen statt ${s.columns.length}.`, `Row "${r.label}": ${r.cells.length} cells instead of ${s.columns.length}.`)
  const items: Prim[] = []
  const size = 12
  const cell = (v: string | number | boolean | null) => (typeof v === 'boolean' || v === null ? '' : String(v))
  const colW = [
    Math.min(220, Math.max(60, ...s.rows.map((r) => measure(r.label, size, true)))) + 20,
    ...s.columns.map((c, i) => Math.min(190, Math.max(44, ...wrap(c, 110, size, true).map((l) => measure(l, size, true)), ...s.rows.map((r) => measure(cell(r.cells[i]), size)))) + 20),
  ]
  const X = colW.reduce<number[]>((a, w) => [...a, a[a.length - 1] + w], [0])
  const total = X[X.length - 1]
  const row = (texts: string[], y: number, bold: (i: number) => boolean, fill?: string) => {
    const lines = texts.map((v, i) => (v ? wrap(v, colW[i] - 18, size, bold(i)).map((text): Line => ({ text, size, bold: bold(i) })) : []))
    const h = Math.max(30, ...lines.map((l) => heightOf(l) + 14))
    if (fill) items.push({ p: 'box', x: 0, y, w: total, h, lines: [], fill, r: 0 })
    lines.forEach((l, i) => l.length && items.push({ p: 'box', x: X[i], y, w: colW[i], h, lines: l, align: i ? 'center' : 'left', r: 0 }))
    return h
  }
  let y = row(['', ...s.columns], 0, () => true, '#f4f3ef')
  items.push({ p: 'path', pts: [[0, y], [total, y]], color: '#a39f93', width: 1.4 })
  for (const r of s.rows) {
    const h = row([r.label, ...r.cells.map(cell)], y, (i) => i === 0)
    r.cells.forEach((v, i) => {
      const [cx, cy] = [X[i + 1] + colW[i + 1] / 2, y + h / 2]
      if (v === true) items.push({ p: 'path', pts: [[cx - 6, cy], [cx - 1.5, cy + 5], [cx + 7, cy - 6]], color: COLOR.green.line, width: 2.4 })
      else if (v === false || v === null) items.push({ p: 'path', pts: [[cx - 4, cy], [cx + 4, cy]], color: '#c9c5b9', width: 2 })
    })
    y += h
    items.push({ p: 'path', pts: [[0, y], [total, y]], color: HAIR, width: 1 })
  }
  return fit(items)
}

function stages(s: Extract<Spec, { kind: 'stages' }>): Scene {
  const items: Prim[] = []
  const w = 196
  const gap = 44
  const auto = (i: number): GColor => (i === 0 ? 'blue' : i === s.stages.length - 1 ? 'green' : 'yellow')
  const heads = s.stages.map((x) => labelLines(x.title, undefined, w - 24))
  const headH = Math.max(...heads.map(heightOf)) + 18
  s.stages.forEach((x, i) => {
    const c = COLOR[x.color ?? auto(i)]
    const left = i * (w + gap)
    items.push({ p: 'box', id: `s${i}`, x: left, y: 0, w, h: headH, lines: heads[i], fill: c.fill, stroke: c.line, r: 9 })
    let y = headH + 10
    for (const it of x.items) {
      const lines = wrap(it, w - 24, 12).map((text): Line => ({ text, size: 12 }))
      const h = heightOf(lines) + 14
      items.push({ p: 'box', x: left, y, w, h, lines, fill: '#ffffff', stroke: HAIR, r: 7, align: 'left' })
      y += h + 7
    }
    if (i) items.push({ p: 'path', pts: [[left - gap + 3, headH / 2], [left - 4, headH / 2]], from: `s${i - 1}`, to: `s${i}`, arrow: true, width: 1.8 })
  })
  return fit(items)
}

/** Alles in den sichtbaren Bereich schieben und die Größe bestimmen. */
function fit(items: Prim[]): Scene {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity]
  const add = (x: number, y: number) => ((x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y)))
  for (const i of items) {
    if (i.p === 'box') add(i.x, i.y), add(i.x + i.w, i.y + i.h)
    else if (i.p === 'path') i.pts.forEach((q) => add(...q))
    else if (i.p === 'dot') add(i.x - i.r, i.y - i.r), add(i.x + i.r, i.y + i.r)
    else {
      const w = measure(i.line.text, i.line.size, i.line.bold)
      const h = i.line.size / 2 + 2
      if (i.rotate) add(i.x - h, i.y - w / 2), add(i.x + h, i.y + w / 2)
      else {
        const left = i.align === 'center' ? i.x - w / 2 : i.align === 'right' ? i.x - w : i.x
        add(left, i.y - h), add(left + w, i.y + h)
      }
    }
  }
  const [dx, dy] = [PAD - x0, PAD - y0]
  for (const i of items) {
    if (i.p === 'path') i.pts = i.pts.map(([x, y]) => [x + dx, y + dy])
    else (i.x += dx), (i.y += dy)
  }
  return { w: Math.ceil(x1 - x0 + 2 * PAD), h: Math.ceil(y1 - y0 + 2 * PAD), items }
}

/* ---------------- Ausgabe ---------------- */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const r1 = (n: number) => Math.round(n * 10) / 10

/** Pfeilspitze als Dreieck (Marker unterstützt nicht jeder SVG-Leser). */
function head(pts: Pt[], size = 8): Pt[] {
  const [x, y] = pts[pts.length - 1]
  const [px, py] = pts[pts.length - 2]
  const a = Math.atan2(y - py, x - px)
  return [[x, y], [x - size * Math.cos(a - 0.42), y - size * Math.sin(a - 0.42)], [x - size * Math.cos(a + 0.42), y - size * Math.sin(a + 0.42)]]
}
/** Lage der Textzeilen in einem Kasten: [x, Grundlinie]. */
function* rows(b: Extract<Prim, { p: 'box' }>): Generator<[Line, number, number]> {
  let y = b.top ? b.y + 5 : b.y + (b.h - heightOf(b.lines)) / 2
  for (const l of b.lines) {
    yield [l, b.align === 'left' ? b.x + (b.stroke || b.fill ? 11 : b.r === 0 ? 10 : 0) : b.x + b.w / 2, y + l.size * 1.0]
    y += l.size * LH
  }
}

export function toSvg(s: Scene): string {
  const o = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s.w} ${s.h}" width="${s.w}" height="${s.h}" font-family="${FONT}, Helvetica, Arial, sans-serif">`, `<rect width="${s.w}" height="${s.h}" fill="#ffffff"/>`]
  const txt = (l: Line, x: number, y: number, anchor: string, extra = '') =>
    o.push(`<text x="${r1(x)}" y="${r1(y)}" font-size="${l.size}"${l.bold ? ' font-weight="bold"' : ''} fill="${l.color ?? INK}"${anchor === 'start' ? '' : ` text-anchor="${anchor}"`}${extra}>${esc(l.text)}</text>`)
  for (const i of s.items) {
    if (i.p === 'box') {
      if (i.fill || i.stroke) o.push(`<rect x="${r1(i.x)}" y="${r1(i.y)}" width="${r1(i.w)}" height="${r1(i.h)}" rx="${i.r ?? 8}" fill="${i.fill ?? 'none'}"${i.stroke ? ` stroke="${i.stroke}"${i.dash ? ' stroke-dasharray="5 4"' : ''}` : ''}/>`)
      for (const [l, x, y] of rows(i)) txt(l, x, y, i.align === 'left' ? 'start' : 'middle')
    } else if (i.p === 'path') {
      o.push(`<polyline points="${i.pts.map((q) => q.map(r1).join(',')).join(' ')}" fill="none" stroke="${i.color ?? INK_2}" stroke-width="${i.width ?? 1.5}" stroke-linejoin="round" stroke-linecap="round"${i.dash ? ' stroke-dasharray="5 4"' : ''}/>`)
      if (i.arrow) o.push(`<polygon points="${head(i.pts).map((q) => q.map(r1).join(',')).join(' ')}" fill="${i.color ?? INK_2}"/>`)
    } else if (i.p === 'dot') o.push(`<circle cx="${r1(i.x)}" cy="${r1(i.y)}" r="${i.r}" fill="${i.fill}"/>`)
    else {
      const y = i.y + i.line.size * 0.35
      const anchor = i.align === 'center' ? 'middle' : i.align === 'right' ? 'end' : 'start'
      if (i.halo) {
        const w = measure(i.line.text, i.line.size, i.line.bold)
        o.push(`<rect x="${r1(i.x - w / 2 - 3)}" y="${r1(i.y - i.line.size * 0.65)}" width="${r1(w + 6)}" height="${r1(i.line.size * 1.3)}" fill="#ffffff" fill-opacity="0.9"/>`)
      }
      txt(i.line, i.x, y, anchor, i.rotate ? ` transform="rotate(-90 ${r1(i.x)} ${r1(i.y)})"` : '')
    }
  }
  return o.join('') + '</svg>'
}

function paint(c: SKRSContext2D, s: Scene) {
  c.fillStyle = '#ffffff'
  c.fillRect(0, 0, s.w, s.h)
  const txt = (l: Line, x: number, y: number, align: 'left' | 'center' | 'right') => {
    c.font = fontOf(l.size, l.bold)
    c.fillStyle = l.color ?? INK
    c.textAlign = align
    c.fillText(l.text, x, y)
  }
  for (const i of s.items) {
    if (i.p === 'box') {
      c.beginPath()
      c.roundRect(i.x, i.y, i.w, i.h, i.r ?? 8)
      if (i.fill) (c.fillStyle = i.fill), c.fill()
      if (i.stroke) {
        c.setLineDash(i.dash ? [5, 4] : [])
        c.lineWidth = 1
        c.strokeStyle = i.stroke
        c.stroke()
        c.setLineDash([])
      }
      for (const [l, x, y] of rows(i)) txt(l, x, y, i.align === 'left' ? 'left' : 'center')
    } else if (i.p === 'path') {
      c.beginPath()
      i.pts.forEach(([x, y], k) => (k ? c.lineTo(x, y) : c.moveTo(x, y)))
      c.setLineDash(i.dash ? [5, 4] : [])
      c.lineWidth = i.width ?? 1.5
      c.lineJoin = c.lineCap = 'round'
      c.strokeStyle = i.color ?? INK_2
      c.stroke()
      c.setLineDash([])
      if (i.arrow) {
        c.beginPath()
        head(i.pts).forEach(([x, y], k) => (k ? c.lineTo(x, y) : c.moveTo(x, y)))
        c.closePath()
        c.fillStyle = i.color ?? INK_2
        c.fill()
      }
    } else if (i.p === 'dot') {
      c.beginPath()
      c.arc(i.x, i.y, i.r, 0, 7)
      c.fillStyle = i.fill
      c.fill()
    } else {
      if (i.halo) {
        const w = measure(i.line.text, i.line.size, i.line.bold)
        c.fillStyle = 'rgba(255,255,255,0.9)'
        c.fillRect(i.x - w / 2 - 3, i.y - i.line.size * 0.65, w + 6, i.line.size * 1.3)
      }
      c.save()
      c.translate(i.x, i.y)
      if (i.rotate) c.rotate(-Math.PI / 2)
      txt(i.line, 0, i.line.size * 0.35, i.align ?? 'left')
      c.restore()
    }
  }
}

/** Bearbeitbare draw.io-Datei. */
function toDrawio(s: Scene): string {
  const cells: string[] = []
  const ids = new Map<string, string>()
  let n = 2
  const geo = (x: number, y: number, w: number, h: number) => `<mxGeometry x="${r1(x)}" y="${r1(y)}" width="${r1(w)}" height="${r1(h)}" as="geometry"/>`
  const html = (l: Line) => {
    const body = l.bold ? `<b>${esc(l.text)}</b>` : esc(l.text)
    return `<font style="font-size: ${l.size}px" color="${l.color ?? INK}">${body}</font>`
  }
  for (const i of s.items) {
    if (i.p === 'path') continue
    const id = String(n++)
    if (i.p === 'box') {
      if (i.id) ids.set(i.id, id)
      const style = `rounded=1;absoluteArcSize=1;arcSize=${(i.r ?? 8) * 2};whiteSpace=wrap;html=1;fillColor=${i.fill ?? 'none'};strokeColor=${i.stroke ?? 'none'};${i.dash ? 'dashed=1;' : ''}align=${i.align ?? 'center'};verticalAlign=${i.top ? 'top' : 'middle'};${i.align === 'left' ? 'spacingLeft=6;' : ''}`
      cells.push(`<mxCell id="${id}" value="${esc(i.lines.map(html).join('<br>'))}" style="${style}" vertex="1" parent="1">${geo(i.x, i.y, i.w, i.h)}</mxCell>`)
    } else if (i.p === 'dot') cells.push(`<mxCell id="${id}" value="" style="ellipse;html=1;fillColor=${i.fill};strokeColor=none;" vertex="1" parent="1">${geo(i.x - i.r, i.y - i.r, i.r * 2, i.r * 2)}</mxCell>`)
    else {
      const w = measure(i.line.text, i.line.size, i.line.bold) + 8
      const x = i.align === 'center' ? i.x - w / 2 : i.align === 'right' ? i.x - w + 4 : i.x - 4
      cells.push(`<mxCell id="${id}" value="${esc(html(i.line))}" style="text;html=1;align=center;verticalAlign=middle;spacing=0;${i.rotate ? 'rotation=-90;' : ''}" vertex="1" parent="1">${geo(x, i.y - 9, w, 18)}</mxCell>`)
    }
  }
  for (const i of s.items) {
    if (i.p !== 'path') continue
    const [a, b] = [i.from && ids.get(i.from), i.to && ids.get(i.to)]
    const pt = (q: Pt, as?: string) => `<mxPoint x="${r1(q[0])}" y="${r1(q[1])}"${as ? ` as="${as}"` : ''}/>`
    const mid = i.pts.slice(1, -1)
    cells.push(
      `<mxCell id="${n++}" style="html=1;rounded=1;endArrow=${i.arrow ? 'block' : 'none'};endFill=1;strokeColor=${i.color ?? INK_2};strokeWidth=${i.width ?? 1.5};${i.dash ? 'dashed=1;' : ''}" edge="1" parent="1"${a ? ` source="${a}"` : ''}${b ? ` target="${b}"` : ''}><mxGeometry relative="1" as="geometry">${pt(i.pts[0], 'sourcePoint')}${pt(i.pts[i.pts.length - 1], 'targetPoint')}${mid.length ? `<Array as="points">${mid.map((q) => pt(q)).join('')}</Array>` : ''}</mxGeometry></mxCell>`,
    )
  }
  return `<mxfile host="PaperWorker"><diagram name="Paper Worker" id="pw"><mxGraphModel dx="${s.w}" dy="${s.h}" grid="1" gridSize="10" guides="1" page="1" pageWidth="${Math.max(827, s.w)}" pageHeight="${Math.max(583, s.h)}"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel></diagram></mxfile>`
}

/** Freies SVG: nur zeichnen, nichts nachladen und nichts ausführen. */
export function checkSvg(svg: string): string {
  const s = svg.trim().replace(/^<\?xml[^>]*\?>\s*/, '')
  need(/^<svg[\s>]/i.test(s) && /<\/svg>$/i.test(s), 'Das ist kein vollständiges SVG (<svg …>…</svg>).', 'This is not a complete SVG (<svg …>…</svg>).')
  const bad = /<\s*(script|foreignObject|iframe|object|embed|animate|set)\b|<!(DOCTYPE|ENTITY)|\son\w+\s*=|javascript:|@import|(href|src)\s*=\s*["']\s*(?!#|data:image\/(png|jpeg|webp|gif);)|url\(\s*["']?(?!#)/i.exec(s)
  need(!bad, `Nicht erlaubt im SVG: ${bad?.[0].trim()}`, `Not allowed in the SVG: ${bad?.[0].trim()}`)
  return /\sxmlns\s*=/.test(s.slice(0, s.indexOf('>'))) ? s : s.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"')
}

export function sceneOf(spec: Spec): Scene | null {
  switch (spec.kind) {
    case 'flow':
      return flow(spec)
    case 'tree':
      return tree(spec)
    case 'timeline':
      return timeline(spec)
    case 'chart':
      return chart(spec)
    case 'table':
      return table(spec)
    case 'stages':
      return stages(spec)
    default:
      return null
  }
}

/** SVG und (wo möglich) draw.io-XML zu einer Beschreibung. */
export function draw(spec: Spec): { svg: string; xml: string } {
  const scene = sceneOf(spec)
  if (scene) return { svg: toSvg(scene), xml: toDrawio(scene) }
  if (spec.kind === 'svg') return { svg: checkSvg(spec.svg), xml: '' }
  const xml = (spec as { xml: string }).xml
  need(/<mx(file|GraphModel)/.test(xml), 'Kein draw.io-XML (mxfile oder mxGraphModel erwartet).', 'Not draw.io XML (expected mxfile or mxGraphModel).')
  return { svg: '', xml }
}

function sizeOfSvg(svg: string): [number, number] {
  const tag = svg.slice(0, svg.indexOf('>'))
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag)
  if (vb) return [Number(vb[1]), Number(vb[2])]
  return [Number(/\swidth\s*=\s*["']([\d.]+)/i.exec(tag)?.[1] ?? 800), Number(/\sheight\s*=\s*["']([\d.]+)/i.exec(tag)?.[1] ?? 600)]
}

/** Als Bild: aus der Beschreibung, sonst aus dem gespeicherten SVG (draw.io, frei gezeichnet). */
export async function toPng(g: { spec?: Spec; svg: string }, maxSide = 1600): Promise<Buffer> {
  const scene = g.spec && sceneOf(g.spec)
  const [w, h] = scene ? [scene.w, scene.h] : sizeOfSvg(g.svg)
  const k = Math.min(3, maxSide / Math.max(w, h, 1))
  const canvas = createCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)))
  const c = canvas.getContext('2d')
  if (scene) {
    c.scale(k, k)
    paint(c, scene)
  } else {
    // draw.io legt Text als HTML ab und dazu einen einfachen Ersatz; nur der lässt sich hier zeichnen.
    // Der erste Schritt entfernt den Hinweis „Text is not SVG“, den es für solche Fälle anhängt.
    const plain = g.svg.replace(/<switch>\s*<g requiredFeatures[^>]*\/>[\s\S]*?<\/switch>/gi, '').replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '').replace(/<\/?switch[^>]*>/gi, '')
    c.fillStyle = '#ffffff'
    c.fillRect(0, 0, canvas.width, canvas.height)
    c.drawImage(await loadImage(Buffer.from(plain)), 0, 0, canvas.width, canvas.height)
  }
  return canvas.toBuffer('image/png')
}

/** Für LaTeX: Vektor-PDF, wenn die Beschreibung bekannt ist, sonst ein großes PNG. */
export async function toLatexFile(g: { spec?: Spec; svg: string }): Promise<{ ext: 'pdf' | 'png'; bytes: Buffer }> {
  const scene = g.spec && sceneOf(g.spec)
  if (!scene) return { ext: 'png', bytes: await toPng(g, 2400) }
  const doc = new PDFDocument()
  const k = 0.75 // px → pt
  const c = doc.beginPage(scene.w * k, scene.h * k)
  c.scale(k, k)
  paint(c as SKRSContext2D, scene)
  doc.endPage()
  return { ext: 'pdf', bytes: doc.close() }
}
