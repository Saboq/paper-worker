import type { NRect } from './db'

export interface PageSelection {
  page: number
  rects: NRect[]
  text: string
}

/**
 * Wandelt die aktuelle Browser-Textauswahl in seitenrelative Rechtecke um.
 * Eine Auswahl über mehrere Seiten wird pro Seite aufgeteilt.
 */
export function readSelection(root: HTMLElement): PageSelection[] {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return []
  const range = sel.getRangeAt(0)
  const out: PageSelection[] = []

  for (const pageEl of root.querySelectorAll<HTMLElement>('.page')) {
    const layer = pageEl.querySelector<HTMLElement>('.textLayer')
    if (!layer || !range.intersectsNode(layer)) continue
    // Auswahl auf diese Seite zuschneiden
    const r = document.createRange()
    r.selectNodeContents(layer)
    if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset)
    if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset)

    const box = pageEl.getBoundingClientRect()
    const rects: NRect[] = []
    for (const cr of r.getClientRects()) {
      const n = {
        x: (cr.left - box.left) / box.width,
        y: (cr.top - box.top) / box.height,
        w: cr.width / box.width,
        h: cr.height / box.height,
      }
      // Leere Rechtecke und Hilfselemente (z.B. .endOfContent) ignorieren
      if (n.w <= 0.001 || n.h <= 0.002 || n.h > 0.08) continue
      rects.push(n)
    }
    const text = r.toString().replace(/\s+/g, ' ').trim()
    if (rects.length && text) out.push({ page: Number(pageEl.dataset.page), rects: mergeRects(rects), text })
  }
  return out
}

/** Fasst Rechtecke derselben Zeile zusammen – sonst gibt es "Textmarker-Streifen" mit Lücken. */
export function mergeRects(rects: NRect[]): NRect[] {
  const sorted = [...rects].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x)
  const lines: NRect[] = []
  for (const r of sorted) {
    const last = lines[lines.length - 1]
    const sameLine = last && Math.abs(last.y + last.h / 2 - (r.y + r.h / 2)) < Math.min(last.h, r.h) * 0.5
    if (sameLine && r.x <= last.x + last.w + 0.012) {
      const x2 = Math.max(last.x + last.w, r.x + r.w)
      const y1 = Math.min(last.y, r.y)
      const y2 = Math.max(last.y + last.h, r.y + r.h)
      last.x = Math.min(last.x, r.x)
      last.w = x2 - last.x
      last.y = y1
      last.h = y2 - y1
    } else lines.push({ ...r })
  }
  return lines
}

export const hitRect = (rects: NRect[] | undefined, x: number, y: number) =>
  !!rects?.some((r) => x >= r.x && x <= r.x + r.w && y >= r.y - 0.003 && y <= r.y + r.h + 0.003)

/**
 * Randnotizen sollen auf Höhe ihrer Textstelle stehen – dürfen sich aber nicht überlappen.
 * Bekommt die gewünschte Position (anchor) und gemessene Höhe jeder Karte (px)
 * und liefert die tatsächliche top-Position zurück.
 */
export function layoutMargin(items: { id: string; anchor: number; height: number }[], gap = 8): Map<string, number> {
  const tops = new Map<string, number>()
  let cursor = -Infinity
  for (const it of [...items].sort((a, b) => a.anchor - b.anchor)) {
    const top = Math.max(it.anchor, cursor + gap)
    tops.set(it.id, top)
    cursor = top + it.height
  }
  return tops
}
