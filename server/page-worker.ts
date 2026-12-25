import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { createCanvas, GlobalFonts } from '@napi-rs/canvas'
import type { NRect, Stroke } from '../src/model.ts'

/**
 * Eine PDF-Seite im eigenen Thread zeichnen oder Textstellen darauf finden. Läuft getrennt vom Server wie die
 * Textauswertung: Ein defektes PDF kostet höchstens diesen Thread.
 */
export interface Mark {
  rects?: NRect[]
  text?: string // Stelle erst suchen
  color?: string
  stroke?: Stroke
  pos?: { x: number; y: number }
}
export interface PageJob {
  bytes: ArrayBuffer
  libDir: string
  page: number
  find?: string[]
  image?: { maxSide: number; rect?: NRect; marks?: Mark[]; grid?: boolean; type: 'image/png' | 'image/jpeg' }
}
export interface PageResult {
  width: number
  height: number
  found: NRect[][]
  image?: Uint8Array
}

type Matrix = [number, number, number, number, number, number]
const mul = (a: Matrix, b: Matrix): Matrix => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]]

/**
 * Wo steht jeder Buchstabe? Die Textauswertung von pdf.js nennt nur die Breite ganzer Zeilen, im Blocksatz sind die
 * Lücken aber verschieden breit. Darum die Zeichenbefehle mitrechnen – so genau wie beim Darstellen.
 */
function glyphsOf(ops: { fnArray: number[]; argsArray: unknown[] }, unit: (font: string) => number) {
  const O = lib.OPS
  const out: { text: string; x0: number; x1: number; y: number }[] = []
  const stack: (typeof g)[] = []
  let g = { ctm: [1, 0, 0, 1, 0, 0] as Matrix, size: 1, unit: 0.001, char: 0, word: 0, scale: 1, lead: 0, rise: 0 }
  let line: Matrix = [1, 0, 0, 1, 0, 0]
  let x = 0
  const move = (tx: number, ty: number) => ((line = mul(line, [1, 0, 0, 1, tx, ty])), (x = 0))
  ops.fnArray.forEach((fn, i) => {
    const a = (ops.argsArray[i] ?? []) as number[]
    if (fn === O.save) stack.push({ ...g })
    else if (fn === O.restore || fn === O.paintFormXObjectEnd) g = stack.pop() ?? g
    else if (fn === O.transform) g.ctm = mul(g.ctm, a as Matrix)
    else if (fn === O.paintFormXObjectBegin) {
      stack.push({ ...g })
      const m = (a as unknown as [ArrayLike<number> | null])[0]
      if (m) g.ctm = mul(g.ctm, Array.from(m) as Matrix)
    } else if (fn === O.beginText) (line = [1, 0, 0, 1, 0, 0]), (x = 0)
    else if (fn === O.setFont) (g.unit = unit(String(a[0]))), (g.size = a[1])
    else if (fn === O.setCharSpacing) g.char = a[0]
    else if (fn === O.setWordSpacing) g.word = a[0]
    else if (fn === O.setHScale) g.scale = a[0] / 100
    else if (fn === O.setLeading) g.lead = a[0]
    else if (fn === O.setTextRise) g.rise = a[0]
    else if (fn === O.setTextMatrix) (line = Array.from((a.length === 1 ? a[0] : a) as unknown as ArrayLike<number>) as Matrix), (x = 0)
    else if (fn === O.moveText) move(a[0], a[1])
    else if (fn === O.setLeadingMoveText) (g.lead = -a[1]), move(a[0], a[1])
    else if (fn === O.nextLine) move(0, -g.lead)
    else if (fn === O.showText) {
      const m = mul(g.ctm, line)
      for (const c of (a as unknown as [(number | { unicode: string; width: number; isSpace: boolean } | null)[]])[0]) {
        if (typeof c === 'number') x -= (c / 1000) * g.size * g.scale
        else if (c) {
          const w = c.width * g.unit * g.size * g.scale
          const at = (v: number) => m[0] * v + m[2] * g.rise + m[4]
          out.push({ text: c.unicode, x0: at(x), x1: at(x + w), y: m[1] * x + m[3] * g.rise + m[5] })
          x += w + (g.char + (c.isSpace ? g.word : 0)) * g.scale
        }
      }
    }
  })
  return out
}

const job = workerData as PageJob
for (const f of ['Regular', 'Bold']) GlobalFonts.registerFromPath(join(job.libDir, 'standard_fonts', `LiberationSans-${f}.ttf`), 'Paper Sans')
const lib = await import('pdfjs-dist/legacy/build/pdf.mjs')
const dir = (d: string) => join(job.libDir, d) + '/'
const task = lib.getDocument({ data: new Uint8Array(job.bytes), standardFontDataUrl: dir('standard_fonts'), cMapUrl: dir('cmaps'), cMapPacked: true, wasmUrl: dir('wasm'), iccUrl: dir('iccs'), useSystemFonts: false, verbosity: 0 })
try {
  const doc = await task.promise
  if (job.page > doc.numPages) throw new Error(`Page ${job.page} > ${doc.numPages}`)
  const page = await doc.getPage(job.page)
  const base = page.getViewport({ scale: 1 })
  const { width: W, height: H } = base

  /* Text ohne Leerraum und Trennstriche vergleichen – so stören Umbrüche nicht. Jede Stelle kennt ihr Zeichen im PDF. */
  let flat = ''
  const at: { item: number; from: number; to: number }[] = []
  const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s\-‐‑­]/g, '')
  const items: { str: string; transform: number[]; width: number; height: number }[] = []
  const ruler = createCanvas(8, 8).getContext('2d')
  ruler.font = '20px "Paper Sans"'
  const loadText = async () => {
    const glyphs = glyphsOf(await page.getOperatorList(), (f) => (page.commonObjs.has(f) ? page.commonObjs.get(f)?.fontMatrix?.[0] : undefined) ?? 0.001)
    for (const it of (await page.getTextContent()).items as typeof items) {
      if (typeof it.str !== 'string' || !it.str) continue
      const n = items.push(it) - 1
      const [x, y] = [it.transform[4], it.transform[5]]
      const h = it.height || Math.hypot(it.transform[2], it.transform[3])
      const own = glyphs.filter((g) => Math.abs(g.y - y) < h * 0.25 && g.x0 > x - h * 0.2 && g.x1 < x + it.width + h * 0.2)
      const exact = own.map((g) => ({ s: squash(g.text), from: (g.x0 - x) / (it.width || 1), to: (g.x1 - x) / (it.width || 1) }))
      if (exact.length && exact.map((g) => g.s).join('') === squash(it.str)) {
        for (const g of exact) [...g.s].forEach((c, i, all) => ((flat += c), at.push({ item: n, from: g.from + ((g.to - g.from) * i) / all.length, to: g.from + ((g.to - g.from) * (i + 1)) / all.length })))
        continue
      }
      // Sonst (gedrehter Text, Sonderfälle) aus üblichen Buchstabenbreiten schätzen
      const chars = [...it.str]
      const ends = chars.map((_, i) => ruler.measureText(chars.slice(0, i + 1).join('')).width)
      const total = ends[ends.length - 1] || 1
      chars.forEach((c, i) => {
        for (const x of squash(c)) {
          flat += x
          at.push({ item: n, from: (ends[i - 1] ?? 0) / total, to: ends[i] / total })
        }
      })
    }
  }
  const locate = (q: string): NRect[] => {
    const s = squash(q)
    const start = s ? flat.indexOf(s) : -1
    if (start < 0) return []
    const spans = new Map<number, [number, number]>()
    for (const c of at.slice(start, start + s.length)) {
      const v = spans.get(c.item)
      spans.set(c.item, v ? [Math.min(v[0], c.from), Math.max(v[1], c.to)] : [c.from, c.to])
    }
    const out: NRect[] = []
    for (const [n, [a, b]] of spans) {
      const it = items[n]
      const [x, y] = [it.transform[4], it.transform[5]]
      const h = it.height || Math.hypot(it.transform[2], it.transform[3])
      const [x0, y0] = base.convertToViewportPoint(x + it.width * a, y - h * 0.22) as number[]
      const [x1, y1] = base.convertToViewportPoint(x + it.width * b, y + h * 0.85) as number[]
      const r = { x: Math.min(x0, x1) / W, y: Math.min(y0, y1) / H, w: Math.abs(x1 - x0) / W, h: Math.abs(y1 - y0) / H }
      const last = out[out.length - 1]
      // gleiche Zeile: zusammenfassen
      if (last && Math.abs(last.y - r.y) < r.h * 0.5 && r.x - (last.x + last.w) < 0.03 && r.x >= last.x) {
        const right = Math.max(last.x + last.w, r.x + r.w)
        last.w = right - last.x
      } else out.push(r)
    }
    return out
  }
  if (job.find?.length || job.image?.marks?.some((m) => m.text)) await loadText()
  const result: PageResult = { width: W, height: H, found: (job.find ?? []).map(locate) }

  if (job.image) {
    const rect = job.image.rect ?? { x: 0, y: 0, w: 1, h: 1 }
    const scale = Math.min(4, job.image.maxSide / Math.max(rect.w * W, rect.h * H))
    const canvas = createCanvas(Math.max(1, Math.round(rect.w * W * scale)), Math.max(1, Math.round(rect.h * H * scale)))
    const c = canvas.getContext('2d')
    c.fillStyle = '#fff'
    c.fillRect(0, 0, canvas.width, canvas.height)
    const [ox, oy] = [-rect.x * W * scale, -rect.y * H * scale]
    const viewport = page.getViewport({ scale, offsetX: ox, offsetY: oy })
    await page.render({ canvas: null, canvasContext: c as unknown as CanvasRenderingContext2D, viewport }).promise
    c.setTransform(W * scale, 0, 0, H * scale, ox, oy) // ab hier in Seitenanteilen 0..1
    const px = 1 / (W * scale)
    const py = 1 / (H * scale)
    for (const m of job.image.marks ?? []) {
      const rects = m.rects?.length ? m.rects : m.text ? locate(m.text) : []
      c.globalAlpha = 0.4
      c.fillStyle = m.color ?? '#f7d64a'
      for (const r of rects) c.fillRect(r.x, r.y, r.w, r.h)
      c.globalAlpha = 1
      if (m.pos) c.fillRect(Math.min(m.pos.x, 0.97), m.pos.y, 14 * px, 14 * py)
      if (m.stroke) {
        c.save()
        c.setTransform(1, 0, 0, 1, 0, 0)
        c.beginPath()
        m.stroke.points.forEach(([x, y], i) => (i ? c.lineTo(x * W * scale + ox, y * H * scale + oy) : c.moveTo(x * W * scale + ox, y * H * scale + oy)))
        c.lineWidth = m.stroke.width * W * scale
        c.lineJoin = c.lineCap = 'round'
        c.strokeStyle = m.stroke.ink
        c.stroke()
        c.restore()
      }
    }
    if (job.image.grid) {
      c.setTransform(1, 0, 0, 1, 0, 0)
      c.font = 'bold 13px "Paper Sans"'
      c.lineWidth = 1
      const step = rect.w <= 0.35 && rect.h <= 0.35 ? 0.02 : 0.1
      const line = (v: number, vertical: boolean) => {
        const p = vertical ? v * W * scale + ox : v * H * scale + oy
        c.strokeStyle = 'rgba(200,30,30,0.35)'
        c.beginPath()
        if (vertical) c.moveTo(p, 0), c.lineTo(p, canvas.height)
        else c.moveTo(0, p), c.lineTo(canvas.width, p)
        c.stroke()
        const label = v.toFixed(2).replace(/0$/, '')
        c.fillStyle = 'rgba(255,255,255,0.85)'
        c.fillRect(vertical ? p + 1 : 0, vertical ? 0 : p + 1, 32, 15)
        c.fillStyle = '#b01c1c'
        c.fillText(label, vertical ? p + 3 : 2, vertical ? 12 : p + 13)
      }
      for (let i = 1; i * step < 0.999; i++) {
        const v = i * step
        if (v > rect.x && v < rect.x + rect.w) line(v, true)
        if (v > rect.y && v < rect.y + rect.h) line(v, false)
      }
    }
    result.image = new Uint8Array(job.image.type === 'image/jpeg' ? canvas.toBuffer('image/jpeg', 82) : canvas.toBuffer('image/png'))
  }
  parentPort!.postMessage({ ok: true, result })
} catch (e) {
  parentPort!.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) })
} finally {
  await task.destroy()
}
