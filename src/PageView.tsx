import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { COLORS, colorOf } from './colors'
import type { Annotation, NRect, Stroke } from './db'
import { pdfjs, type PDFDocumentProxy } from './pdf'
import { layoutMargin, mergeRects } from './selection'

export type Tool = 'select' | 'highlight' | 'note' | 'pen' | 'eraser' | 'clip'

interface Props {
  doc: PDFDocumentProxy
  pageNum: number
  base: { w: number; h: number } // Seitengröße bei Zoom 1
  scale: number
  annos: Annotation[]
  tool: Tool
  inkColor: string
  activeId: string | null
  scrollRoot: HTMLElement | null
  onPageClick: (page: number, x: number, y: number) => void
  onAddStroke: (page: number, stroke: Stroke) => void
  onErase: (id: string) => void
  onUpdate: (id: string, patch: Partial<Annotation>) => void
  onDelete: (id: string) => void
  onActivate: (id: string | null) => void
  onCite: (a: Annotation) => void
  onAddClip: (page: number, rect: NRect, image: string) => void
  findQuery: string
}

/**
 * Suchbegriff im Text-Layer finden und als Rechtecke (relativ zur Seite) zurückgeben.
 * Der Text einer Zeile ist auf mehrere <span>s verteilt – deshalb werden alle Textknoten
 * zu einem String verbunden und die Treffer per Range wieder auf die Knoten abgebildet.
 */
function findInLayer(layer: HTMLElement, page: HTMLElement, q: string): NRect[][] {
  const query = q.trim()
  if (query.length < 2) return []
  const nodes: { node: Text; start: number }[] = []
  let full = ''
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement
    // Zeilenumbruch nach einem Span, dem ein <br> folgt
    nodes.push({ node: n as Text, start: full.length })
    full += n.textContent ?? ''
    if (el?.nextSibling?.nodeName === 'BR') full += '\n'
  }
  const esc = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*')
  const re = new RegExp(esc, 'gi')
  const box = page.getBoundingClientRect()
  const at = (pos: number) => {
    let lo = 0
    let hi = nodes.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (nodes[mid].start <= pos) lo = mid
      else hi = mid - 1
    }
    const n = nodes[lo]
    return { node: n.node, off: Math.min(pos - n.start, n.node.length) }
  }
  const out: NRect[][] = []
  for (const m of full.matchAll(re)) {
    if (!m[0].length || m.index === undefined) continue
    const a = at(m.index)
    const b = at(m.index + m[0].length - 1)
    const r = document.createRange()
    r.setStart(a.node, a.off)
    r.setEnd(b.node, Math.min(b.off + 1, b.node.length))
    const rects = [...r.getClientRects()]
      .filter((c) => c.width > 0 && c.height > 0)
      .map((c) => ({
        x: (c.left - box.left) / box.width,
        y: (c.top - box.top) / box.height,
        w: c.width / box.width,
        h: c.height / box.height,
      }))
    if (rects.length) out.push(mergeRects(rects))
    if (out.length > 200) break
  }
  return out
}

function PageView(p: Props) {
  const W = p.base.w * p.scale
  const H = p.base.h * p.scale
  const pageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [textReady, setTextReady] = useState(0)
  const [findRects, setFindRects] = useState<NRect[][]>([])

  // Von der KI (MCP) angelegte Markierungen haben nur den Text – Position hier im Text-Layer suchen.
  const pendingKey = p.annos.filter((a) => a.pendingAnchor).map((a) => a.id).join(',')
  useEffect(() => {
    if (!textReady || !textRef.current || !pageRef.current || !pendingKey) return
    for (const a of p.annos) {
      if (!a.pendingAnchor || !a.text) continue
      const words = a.text.split(/\s+/)
      const hit =
        findInLayer(textRef.current, pageRef.current, a.text)[0] ??
        // Fallback bei Silbentrennung/Sonderzeichen: Anfang und Ende getrennt suchen
        (() => {
          const head = findInLayer(textRef.current!, pageRef.current!, words.slice(0, 6).join(' '))[0]
          const tail = findInLayer(textRef.current!, pageRef.current!, words.slice(-6).join(' '))
          const t = tail.find((r) => head && r[0].y >= head[0].y)
          return head && t ? mergeRects([...head, ...t]) : head
        })()
      if (hit?.length) p.onUpdate(a.id, { rects: hit, pendingAnchor: false })
    }
  }, [textReady, pendingKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Suchtreffer neu berechnen, sobald Text-Layer fertig oder Suchbegriff geändert
  useEffect(() => {
    if (!p.findQuery || !textRef.current || !pageRef.current || !textReady) return setFindRects([])
    setFindRects(findInLayer(textRef.current, pageRef.current, p.findQuery))
  }, [p.findQuery, textReady])

  // Nur rendern, was (fast) sichtbar ist – 30 Seiten bleiben so flüssig.
  useEffect(() => {
    const el = pageRef.current
    if (!el) return
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), {
      root: p.scrollRoot,
      rootMargin: '1200px 0px',
    })
    io.observe(el)
    return () => io.disconnect()
  }, [p.scrollRoot])

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    let renderTask: { cancel(): void; promise: Promise<void> } | null = null
    let textLayer: { cancel(): void } | null = null
    ;(async () => {
      const page = await p.doc.getPage(p.pageNum)
      if (cancelled) return
      const viewport = page.getViewport({ scale: p.scale })
      const dpr = Math.min(window.devicePixelRatio || 1, 3)
      const canvas = canvasRef.current!
      canvas.width = Math.floor(viewport.width * dpr)
      canvas.height = Math.floor(viewport.height * dpr)
      renderTask = page.render({
        canvas,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      })
      try {
        await renderTask.promise
      } catch {
        return // abgebrochen (z.B. Zoom-Wechsel)
      }
      if (cancelled) return
      const container = textRef.current!
      container.replaceChildren()
      const tl = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container, viewport })
      textLayer = tl
      await tl.render().catch(() => {})
      if (!cancelled) setTextReady((n) => n + 1)
    })()
    return () => {
      cancelled = true
      renderTask?.cancel()
      textLayer?.cancel()
    }
  }, [visible, p.scale, p.doc, p.pageNum])

  // ---------- Stift ----------
  const [live, setLive] = useState<[number, number][] | null>(null)
  const drawing = useRef<[number, number][] | null>(null)
  const inkMode = p.tool === 'pen' || p.tool === 'eraser'

  const norm = (e: React.PointerEvent | React.MouseEvent): [number, number] => {
    const r = pageRef.current!.getBoundingClientRect()
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]
  }

  const eraseAt = (x: number, y: number) => {
    const tol = 8 / W
    for (const a of p.annos) {
      if (a.type !== 'ink' || !a.stroke) continue
      if (a.stroke.points.some(([px, py]) => Math.hypot(px - x, (py - y) * (H / W)) < tol)) p.onErase(a.id)
    }
  }

  const onPointerDown = (e: React.PointerEvent) => {
    if (!inkMode) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const pt = norm(e)
    if (p.tool === 'eraser') return eraseAt(...pt)
    drawing.current = [pt]
    setLive([pt])
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (!inkMode || !(e.buttons & 1)) return
    const pt = norm(e)
    if (p.tool === 'eraser') return eraseAt(...pt)
    if (drawing.current) {
      drawing.current.push(pt)
      setLive([...drawing.current])
    }
  }
  const onPointerUp = () => {
    const pts = drawing.current
    drawing.current = null
    setLive(null)
    if (pts && pts.length > 1) p.onAddStroke(p.pageNum, { points: simplify(pts, 0.6 / W), width: 2 / p.base.w, ink: p.inkColor })
  }

  // ---------- Ausschnitt (Abbildung/Tabelle/Formel) ----------
  const [clipDraft, setClipDraft] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const clipRect = (d: NonNullable<typeof clipDraft>): NRect => ({
    x: Math.max(0, Math.min(d.x0, d.x1)),
    y: Math.max(0, Math.min(d.y0, d.y1)),
    w: Math.abs(d.x1 - d.x0),
    h: Math.abs(d.y1 - d.y0),
  })
  const cropCanvas = (r: NRect) => {
    const c = canvasRef.current!
    const sx = r.x * c.width
    const sy = r.y * c.height
    const sw = Math.max(1, r.w * c.width)
    const sh = Math.max(1, r.h * c.height)
    const k = Math.min(1, 1600 / sw) // große Ausschnitte verkleinern
    const out = document.createElement('canvas')
    out.width = Math.round(sw * k)
    out.height = Math.round(sh * k)
    const ctx = out.getContext('2d')!
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(c, sx, sy, sw, sh, 0, 0, out.width, out.height)
    return out.toDataURL('image/png')
  }

  const highlights = p.annos.filter((a) => a.type === 'highlight')
  const strokes = p.annos.filter((a) => a.type === 'ink')
  const notes = p.annos.filter((a) => a.type === 'note')
  const clips = p.annos.filter((a) => a.type === 'clip')

  // ---------- Randspalte ----------
  const marginItems = p.annos
    .filter((a) => a.type === 'note' || a.type === 'clip' || (a.type === 'highlight' && (a.comment || a.id === p.activeId)))
    .map((a) => ({ a, anchor: (a.pos?.y ?? a.rects?.[0]?.y ?? 0) * H }))
  const cardRefs = useRef(new Map<string, HTMLDivElement>())
  const [tops, setTops] = useState<Map<string, number>>(new Map())
  useLayoutEffect(() => {
    const items = marginItems.map((m) => ({
      id: m.a.id,
      anchor: m.anchor,
      height: cardRefs.current.get(m.a.id)?.offsetHeight ?? 60,
    }))
    const next = layoutMargin(items)
    const same = next.size === tops.size && [...next].every(([k, v]) => tops.get(k) === v)
    if (!same) setTops(next)
  })

  return (
    <div className="page-row" data-row={p.pageNum}>
      <div
        ref={pageRef}
        className={`page tool-${p.tool}`}
        data-page={p.pageNum}
        style={{ width: W, height: H, ['--total-scale-factor' as string]: p.scale }}
        onClick={(e) => {
          if (inkMode) return
          if (window.getSelection()?.isCollapsed === false) return
          p.onPageClick(p.pageNum, ...norm(e))
        }}
      >
        <canvas ref={canvasRef} style={{ width: W, height: H }} />
        <div className="hl-layer">
          {highlights.map((a) =>
            (a.rects ?? []).map((r, i) => (
              <div
                key={a.id + i}
                className={'hl' + (a.id === p.activeId ? ' active' : '')}
                style={{
                  left: r.x * W,
                  top: r.y * H,
                  width: r.w * W,
                  height: r.h * H,
                  background: colorOf(a.color).hex,
                }}
              />
            )),
          )}
          {findRects.map((rs, i) =>
            rs.map((r, j) => (
              <div
                key={`f${i}-${j}`}
                className="find-hit"
                style={{ left: r.x * W - 1, top: r.y * H - 1, width: r.w * W + 2, height: r.h * H + 2 }}
              />
            )),
          )}
        </div>
        <div ref={textRef} className="textLayer" />
        <svg
          className={'ink-layer' + (inkMode ? ' on' : '')}
          width={W}
          height={H}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        >
          {strokes.map((a) => (
            <path key={a.id} d={toPath(a.stroke!.points, W, H)} stroke={a.stroke!.ink} strokeWidth={a.stroke!.width * W} />
          ))}
          {live && <path d={toPath(live, W, H)} stroke={p.inkColor} strokeWidth={2 * p.scale} />}
        </svg>
        {notes.map((n) => (
          <button
            key={n.id}
            className={'pin' + (n.id === p.activeId ? ' active' : '')}
            style={{ left: n.pos!.x * W, top: n.pos!.y * H, background: colorOf(n.color).hex }}
            onClick={(e) => {
              e.stopPropagation()
              p.onActivate(n.id)
            }}
            title={n.comment || 'Notiz'}
          />
        ))}
        {highlights
          .filter((a) => a.comment && a.rects?.length)
          .map((a) => {
            const last = a.rects![a.rects!.length - 1]
            return (
              <span key={a.id} className="hl-mark" style={{ left: (last.x + last.w) * W + 2, top: last.y * H - 6 }}>
                ✎
              </span>
            )
          })}
        {clips.map((c) => {
          const r = c.rects?.[0]
          if (!r) return null
          return (
            <div
              key={c.id}
              className={'clip-box' + (c.id === p.activeId ? ' active' : '')}
              style={{ left: r.x * W, top: r.y * H, width: r.w * W, height: r.h * H, borderColor: colorOf(c.color).hex }}
              onClick={(e) => {
                e.stopPropagation()
                p.onActivate(c.id)
              }}
            >
              <span className="clip-tag" style={{ background: colorOf(c.color).hex }}>
                {c.caption || 'Ausschnitt'}
              </span>
            </div>
          )
        })}
        {p.tool === 'clip' && (
          <div
            className="clip-layer"
            onMouseDown={(e) => {
              e.preventDefault()
              const [x, y] = norm(e)
              setClipDraft({ x0: x, y0: y, x1: x, y1: y })
            }}
            onMouseMove={(e) => {
              if (!clipDraft || !(e.buttons & 1)) return
              const [x, y] = norm(e)
              setClipDraft({ ...clipDraft, x1: x, y1: y })
            }}
            onMouseUp={() => {
              if (!clipDraft) return
              const r = clipRect(clipDraft)
              setClipDraft(null)
              if (r.w * W > 12 && r.h * H > 12) p.onAddClip(p.pageNum, r, cropCanvas(r))
            }}
          >
            {clipDraft && (() => {
              const r = clipRect(clipDraft)
              return <div className="clip-draft" style={{ left: r.x * W, top: r.y * H, width: r.w * W, height: r.h * H }} />
            })()}
          </div>
        )}
        <div className="page-num">{p.pageNum}</div>
      </div>

      <div className="margin" style={{ height: H }}>
        {marginItems.map(({ a }) => (
          <MarginCard
            key={a.id}
            a={a}
            top={tops.get(a.id) ?? 0}
            active={a.id === p.activeId}
            refCb={(el) => (el ? cardRefs.current.set(a.id, el) : cardRefs.current.delete(a.id))}
            onUpdate={p.onUpdate}
            onDelete={p.onDelete}
            onActivate={p.onActivate}
            onCite={p.onCite}
          />
        ))}
      </div>
    </div>
  )
}

function MarginCard(props: {
  a: Annotation
  top: number
  active: boolean
  refCb: (el: HTMLDivElement | null) => void
  onUpdate: Props['onUpdate']
  onDelete: Props['onDelete']
  onActivate: Props['onActivate']
  onCite: Props['onCite']
}) {
  const { a, active } = props
  const [text, setText] = useState(a.comment ?? '')
  const ta = useRef<HTMLTextAreaElement>(null)
  const timer = useRef<number>(0)

  useEffect(() => {
    if (active && !a.comment) ta.current?.focus()
  }, [active]) // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const el = ta.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = el.scrollHeight + 'px'
    }
  }, [text])

  const save = (v: string) => {
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => props.onUpdate(a.id, { comment: v }), 400)
  }
  const c = colorOf(a.color)

  return (
    <div
      ref={props.refCb}
      className={'mcard' + (active ? ' active' : '')}
      style={{ top: props.top, borderLeftColor: c.hex }}
      onClick={() => props.onActivate(a.id)}
    >
      {a.type === 'highlight' && <div className="mcard-quote">„{shorten(a.text ?? '', 90)}“</div>}
      {a.type === 'clip' && (
        <>
          {a.image && <img className="mcard-clip" src={a.image} alt={a.caption} />}
          <input
            className="mcard-caption"
            defaultValue={a.caption ?? ''}
            placeholder="Beschriftung, z.B. Abb. 2: Architektur"
            onClick={(e) => e.stopPropagation()}
            onBlur={(e) => e.target.value !== (a.caption ?? '') && props.onUpdate(a.id, { caption: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
        </>
      )}
      <textarea
        ref={ta}
        data-anno={a.id}
        rows={1}
        value={text}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.blur()
        }}
        placeholder={a.type === 'note' ? 'Notiz…' : a.type === 'clip' ? 'Notiz zum Ausschnitt…' : 'Gedanke zur Stelle…'}
        onChange={(e) => {
          setText(e.target.value)
          save(e.target.value)
        }}
        onBlur={() => {
          clearTimeout(timer.current)
          if (text !== (a.comment ?? '')) props.onUpdate(a.id, { comment: text })
          // leere Notiz ohne Inhalt wieder entfernen
          if (a.type === 'note' && !text.trim()) props.onDelete(a.id)
        }}
      />
      {active && (
        <div className="mcard-tools">
          {COLORS.map((col) => (
            <button
              key={col.key}
              className={'dot' + (col.key === a.color ? ' on' : '')}
              style={{ background: col.hex }}
              title={col.label}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation()
                props.onUpdate(a.id, { color: col.key })
              }}
            />
          ))}
          <span className="mcard-label">{c.label}</span>
          {(a.type === 'highlight' || a.type === 'clip') && (
            <button
              className="icon-btn"
              title="Zitat mit Beleg kopieren (K)"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation()
                props.onCite(a)
              }}
            >
              „“
            </button>
          )}
          <button
            className="icon-btn"
            title="Löschen"
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation()
              props.onDelete(a.id)
            }}
          >
            🗑
          </button>
        </div>
      )}
    </div>
  )
}

const shorten = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

function toPath(pts: [number, number][], W: number, H: number) {
  if (!pts.length) return ''
  const P = pts.map(([x, y]) => [x * W, y * H])
  let d = `M${P[0][0].toFixed(1)},${P[0][1].toFixed(1)}`
  for (let i = 1; i < P.length - 1; i++) {
    const mx = (P[i][0] + P[i + 1][0]) / 2
    const my = (P[i][1] + P[i + 1][1]) / 2
    d += ` Q${P[i][0].toFixed(1)},${P[i][1].toFixed(1)} ${mx.toFixed(1)},${my.toFixed(1)}`
  }
  const l = P[P.length - 1]
  return d + ` L${l[0].toFixed(1)},${l[1].toFixed(1)}`
}

/** Punkte ausdünnen, die näher als `tol` beieinander liegen – spart Speicher. */
function simplify(pts: [number, number][], tol: number) {
  const out = [pts[0]]
  for (const p of pts.slice(1)) {
    const l = out[out.length - 1]
    if (Math.hypot(p[0] - l[0], p[1] - l[1]) > tol) out.push(p)
  }
  if (out[out.length - 1] !== pts[pts.length - 1]) out.push(pts[pts.length - 1])
  return out
}

export default memo(PageView)
