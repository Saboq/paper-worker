import { tl } from './dictionary'
import { validAnno } from './model'
import { useLiveQuery } from './live'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { go } from './App'
import { copyText, quoteWithCite } from './cite'
import { COLORS, INK_COLORS, colorOf } from './colors'
import { db, uid, type Annotation, type NRect, type Stroke } from './db'
import Icon from './Icon'
import Menu from './Menu'
import PageView, { type Tool } from './PageView'
import { openPdf, readMeta, type PDFDocumentProxy } from './pdf'
import { indexPaper } from './textindex'
import { hitRect, readSelection, type PageSelection } from './selection'
import Sidebar from './Sidebar'
import TextView from './TextView'

const TOOLS: { key: Tool; label: string; hint: string }[] = [
  { key: 'select', label: 'Auswählen', hint: 'V' },
  { key: 'highlight', label: 'Textmarker (Auswahl wird sofort markiert)', hint: 'H' },
  { key: 'note', label: 'Randnotiz (Klick auf die Seite)', hint: 'N' },
  { key: 'clip', label: 'Ausschnitt: Abbildung, Tabelle oder Formel aufziehen', hint: 'A' },
  { key: 'pen', label: 'Stift', hint: 'P' },
  { key: 'eraser', label: 'Radierer', hint: 'E' },
]

/** Auswahl in der Textansicht → Seite + Text (Rechtecke werden später im PDF ermittelt). */
function readTextViewSelection(): PageSelection[] {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed) return []
  const node = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement
  const page = Number(node?.closest<HTMLElement>('[data-tvpage]')?.dataset.tvpage)
  const text = sel.toString().replace(/\s+/g, ' ').trim()
  return page && text.length > 2 ? [{ page, rects: [], text }] : []
}

/** Fokus in das Kommentarfeld einer Annotation setzen (Tastatur-Workflow). */
export function focusComment(id: string | null) {
  if (!id) return
  setTimeout(() => {
    const ta = document.querySelector<HTMLTextAreaElement>(`textarea[data-anno="${id}"]`)
    if (ta) {
      ta.focus()
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }
  }, 30)
}

export default function Reader({ paperId }: { paperId: string }) {
  const paper = useLiveQuery(() => db.papers.get(paperId), [paperId])
  const annosQ = useLiveQuery(async () => (await db.annotations.where('paperId').equals(paperId).toArray()).filter(validAnno), [paperId])
  const annos = useMemo(() => annosQ ?? [], [annosQ])

  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [sizes, setSizes] = useState<{ w: number; h: number }[]>([])
  const [error, setError] = useState('')
  const [scale, setScale] = useState(0)
  const [tool, setTool] = useState<Tool>('select')
  const [color, setColor] = useState<string>('yellow')
  const [inkColor, setInkColor] = useState(INK_COLORS[0])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [popover, setPopover] = useState<{ x: number; y: number; sels: PageSelection[] } | null>(null)
  const [page, setPage] = useState(1)
  const [sidebar, setSidebar] = useState(true)
  // Breite der Seitenleiste: per Ziehgriff verstellbar, bleibt gespeichert. Doppelklick = Standard.
  const [sideW, setSideW] = useState(() => Number(localStorage.getItem('pw-side-w')) || 360)
  useEffect(() => localStorage.setItem('pw-side-w', String(sideW)), [sideW])
  const startSideDrag = (e: React.MouseEvent) => {
    e.preventDefault()
    const right = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect().right
    const move = (ev: MouseEvent) => setSideW(Math.round(Math.min(Math.max(280, right - ev.clientX), window.innerWidth - 320)))
    const up = () => {
      document.body.classList.remove('dragging-split')
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
    }
    document.body.classList.add('dragging-split')
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  }
  const [help, setHelp] = useState(false)
  const [focus, setFocus] = useState(false)
  const [textMode, setTextMode] = useState(() => localStorage.getItem('pw-textmode') === '1')
  const [pdfDark, setPdfDark] = useState(() => localStorage.getItem('pw-pdfdark') === '1')
  const [tvSize, setTvSize] = useState(() => Number(localStorage.getItem('pw-tvsize') ?? 18))
  useEffect(() => {
    localStorage.setItem('pw-textmode', textMode ? '1' : '0')
    localStorage.setItem('pw-pdfdark', pdfDark ? '1' : '0')
    localStorage.setItem('pw-tvsize', String(tvSize))
  }, [textMode, pdfDark, tvSize])
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)

  // ---------- Suche im Dokument (⌘F) & Übergabe aus der Volltextsuche ----------
  const handoff = useRef<{ q: string; page: number; annoId?: string } | null>(null)
  if (handoff.current === null) {
    const raw = sessionStorage.getItem('pw-find')
    const focus = sessionStorage.getItem('pw-focus')
    sessionStorage.removeItem('pw-find')
    sessionStorage.removeItem('pw-focus')
    const f = raw ? JSON.parse(raw) : null
    const fo = focus ? JSON.parse(focus) : null
    handoff.current =
      f?.paperId === paperId ? { q: f.q, page: f.page, annoId: fo?.paperId === paperId ? fo.annoId : undefined } : { q: '', page: 0 }
  }
  const [find, setFind] = useState({ open: !!handoff.current.q, q: handoff.current.q })
  const [findPages, setFindPages] = useState<number[]>([])
  const findInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (handoff.current?.annoId) setActiveId(handoff.current.annoId)
  }, [])
  useEffect(() => {
    const q = find.q.trim().toLowerCase().replace(/\s+/g, ' ')
    if (!find.open || q.length < 2) return setFindPages([])
    const t = setTimeout(async () => {
      const texts = await db.texts.where('paperId').equals(paperId).toArray()
      setFindPages(texts.filter((t) => t.text.toLowerCase().includes(q)).map((t) => t.page).sort((a, b) => a - b))
    }, 150)
    return () => clearTimeout(t)
  }, [find, paperId])

  // ---------- PDF laden ----------
  useEffect(() => {
    let task: ReturnType<typeof openPdf> | null = null
    let dead = false
    ;(async () => {
      const file = await db.files.get(paperId)
      if (!file) return setError('nofile')
      // leere Notizen aus abgebrochenen Sitzungen aufräumen
      await db.annotations
        .where('paperId')
        .equals(paperId)
        .filter((a) => a.type === 'note' && !a.comment?.trim())
        .delete()
      task = openPdf(file.data)
      const d = await task.promise
      const s: { w: number; h: number }[] = []
      for (let i = 1; i <= d.numPages; i++) {
        const vp = (await d.getPage(i)).getViewport({ scale: 1 })
        s.push({ w: vp.width, h: vp.height })
      }
      if (dead) return
      setSizes(s)
      setDoc(d)
      const p = await db.papers.get(paperId)
      if (p) db.papers.update(paperId, { openedAt: Date.now(), status: p.status === 'neu' ? 'lese' : p.status })
    })().catch((e) => setError(String(e)))
    return () => {
      dead = true
      task?.destroy()
    }
  }, [paperId])

  // ---------- Startzoom (an Breite anpassen) & letzte Seite ----------
  const restored = useRef(false)
  useEffect(() => {
    if (!doc || !paper || !scrollEl || scale) return
    // Platz für Randspalte (236 + 14 Abstand) + Innenabstand abziehen
    const fit = (scrollEl.clientWidth - 310) / Math.max(...sizes.map((s) => s.w))
    setScale(paper.zoom > 0 ? paper.zoom : Math.min(2.2, Math.max(0.6, Math.round(fit * 20) / 20)))
  }, [doc, paper, scrollEl, sizes, scale])

  useLayoutEffect(() => {
    if (!scale || restored.current || !scrollEl || !paper) return
    restored.current = true
    const target = handoff.current?.page || paper.lastPage
    const row = scrollEl.querySelector<HTMLElement>(`[data-row="${target}"]`)
    if (row && target > 1) scrollEl.scrollTop = row.offsetTop - 16
  }, [scale, scrollEl, paper])

  // Beim Zoomen die Leseposition halten
  const prevScale = useRef(0)
  useLayoutEffect(() => {
    if (!scrollEl || !scale) return
    if (prevScale.current && prevScale.current !== scale) {
      scrollEl.scrollTop = scrollEl.scrollTop * (scale / prevScale.current)
      prevScale.current = scale
      const t = setTimeout(() => db.papers.update(paperId, { zoom: scale }), 500)
      return () => clearTimeout(t)
    }
    prevScale.current = scale
  }, [scale, scrollEl, paperId])

  // ---------- aktuelle Seite verfolgen ----------
  const saveTimer = useRef(0)
  const currentRow = () => {
    if (!scrollEl) return null
    const probe = scrollEl.scrollTop + scrollEl.clientHeight * 0.35
    let cur: HTMLElement | null = null
    for (const row of scrollEl.querySelectorAll<HTMLElement>('.page-row')) {
      if (!cur || row.offsetTop <= probe) cur = row
      else break
    }
    return cur
  }
  const onScroll = () => {
    setPopover(null)
    const row = currentRow()
    const current = row ? Number(row.dataset.row) : 1
    if (current !== page) {
      setPage(current)
      clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => db.papers.update(paperId, { lastPage: current }), 600)
    }
  }

  // ---------- Annotationen ----------
  const byPage = useMemo(() => {
    const m = new Map<number, Annotation[]>()
    for (const a of annos) m.set(a.page, [...(m.get(a.page) ?? []), a])
    return m
  }, [annos])
  const EMPTY = useMemo<Annotation[]>(() => [], [])

  const add = useCallback(
    async (a: Omit<Annotation, 'id' | 'paperId' | 'createdAt' | 'updatedAt'>) => {
      const now = Date.now()
      const id = uid()
      await db.annotations.add({ ...a, id, paperId, createdAt: now, updatedAt: now })
      return id
    },
    [paperId],
  )
  const update = useCallback((id: string, patch: Partial<Annotation>) => {
    db.annotations.update(id, { ...patch, updatedAt: Date.now() })
  }, [])
  const remove = useCallback((id: string) => {
    db.annotations.delete(id)
    setActiveId((cur) => (cur === id ? null : cur))
  }, [])

  const createHighlights = useCallback(
    async (sels: PageSelection[], c: string) => {
      let first: string | null = null
      for (const s of sels) {
        const id = await add({ type: 'highlight', page: s.page, color: c, rects: s.rects, text: s.text, comment: '', pendingAnchor: !s.rects.length })
        first ??= id
      }
      window.getSelection()?.removeAllRanges()
      setPopover(null)
      return first
    },
    [add],
  )

  const highlightAndComment = async (sels: PageSelection[], c: string) => {
    const id = await createHighlights(sels, c)
    setActiveId(id)
    focusComment(id)
  }

  const onMouseUp = () => {
    if (tool !== 'select' && tool !== 'highlight') return
    setTimeout(() => {
      if (!scrollEl) return
      const sels = textMode ? readTextViewSelection() : readSelection(scrollEl)
      if (!sels.length) return
      if (tool === 'highlight') return void createHighlights(sels, color)
      const r = window.getSelection()!.getRangeAt(0).getBoundingClientRect()
      setPopover({ x: r.left + r.width / 2, y: r.top, sels })
    }, 0)
  }

  const annosRef = useRef(annos)
  annosRef.current = annos
  const toolRef = useRef({ tool, color })
  toolRef.current = { tool, color }

  const onPageClick = useCallback(
    async (pg: number, x: number, y: number) => {
      const { tool, color } = toolRef.current
      if (tool === 'note') {
        const id = await add({ type: 'note', page: pg, color, pos: { x, y }, comment: '' })
        setActiveId(id)
        focusComment(id)
        return
      }
      const hit = [...annosRef.current]
        .reverse()
        .find((a) => (a.type === 'highlight' || a.type === 'clip') && a.page === pg && hitRect(a.rects, x, y))
      setActiveId(hit?.id ?? null)
    },
    [add],
  )

  /** Notiz ohne Klicken: an den Rand der aktuell sichtbaren Seite (Shift+N). */
  const quickNote = async () => {
    const row = currentRow()
    if (!row || !scrollEl) return
    const y = Math.min(0.95, Math.max(0.02, (scrollEl.scrollTop + 120 - row.offsetTop) / row.offsetHeight))
    const id = await add({ type: 'note', page: Number(row.dataset.row), color, pos: { x: 0.985, y }, comment: '' })
    setActiveId(id)
    focusComment(id)
  }

  const onAddClip = useCallback(
    async (pg: number, rect: NRect, image: string) => {
      const id = await add({ type: 'clip', page: pg, color: toolRef.current.color, rects: [rect], image, caption: '', comment: '' })
      setActiveId(id)
      setTool('select')
      setTimeout(() => document.querySelector<HTMLInputElement>('.mcard.active .mcard-caption')?.focus(), 80)
    },
    [add],
  )

  const onAddStroke = useCallback(
    (pg: number, stroke: Stroke) => void add({ type: 'ink', page: pg, color: 'ink', stroke }),
    [add],
  )

  const jumpTo = useCallback(
    (pg: number, y = 0, id?: string) => {
      if (!scrollEl) return
      const row = scrollEl.querySelector<HTMLElement>(`[data-row="${pg}"]`)
      if (!row) return
      scrollEl.scrollTo({ top: row.offsetTop + y * row.offsetHeight - 140, behavior: 'smooth' })
      if (id) setActiveId(id)
    },
    [scrollEl],
  )

  const paperRef = useRef(paper)
  paperRef.current = paper

  // ---------- Lesezeit erfassen (für Leseplan & Statistik) ----------
  const pageNow = useRef(page)
  pageNow.current = page
  useEffect(() => {
    let lastActivity = Date.now()
    const active = () => (lastActivity = Date.now())
    const evs = ['mousemove', 'keydown', 'wheel', 'mousedown'] as const
    evs.forEach((e) => addEventListener(e, active, { passive: true }))
    const tick = setInterval(async () => {
      // nur zählen, wenn der Tab sichtbar ist und in den letzten 2 Minuten gelesen/gescrollt wurde
      if (document.visibilityState !== 'visible' || Date.now() - lastActivity > 120_000) return
      const date = new Date().toLocaleDateString('sv-SE') // yyyy-mm-dd in lokaler Zeit
      const id = `${paperId}:${date}`
      const cur = await db.reading.get(id)
      const pages = new Set(cur?.pages ?? [])
      pages.add(pageNow.current)
      await db.reading.put({
        id,
        paperId,
        projectId: paperRef.current?.projectId ?? null,
        date,
        seconds: (cur?.seconds ?? 0) + 30,
        pages: [...pages].sort((a, b) => a - b),
      })
    }, 30_000)
    return () => {
      clearInterval(tick)
      evs.forEach((e) => removeEventListener(e, active))
    }
  }, [paperId])
  const onCite = useCallback((a: Annotation) => {
    if (paperRef.current) copyText(quoteWithCite(a, paperRef.current), 'Zitat kopiert')
  }, [])

  /** Zur nächsten/vorherigen Seite mit Suchtreffer springen. */
  const findStep = (dir: 1 | -1) => {
    if (!findPages.length) return
    const next =
      dir === 1 ? (findPages.find((p) => p > page) ?? findPages[0]) : ([...findPages].reverse().find((p) => p < page) ?? findPages[findPages.length - 1])
    jumpTo(next)
    setPage(next)
  }
  const openFind = () => {
    setFind((f) => ({ ...f, open: true }))
    setTimeout(() => findInput.current?.select(), 20)
  }

  const zoom = (f: number) => setScale((s) => Math.min(4, Math.max(0.4, Math.round(s * f * 100) / 100)))

  // ---------- Tastatur ----------
  const keyState = useRef({ popover, activeId, color })
  keyState.current = { popover, activeId, color }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target instanceof HTMLElement ? e.target : document.body
      if (t.closest('input, textarea, select, [contenteditable]')) {
        if (e.key === 'Escape') t.blur()
        return
      }
      const { popover, activeId, color } = keyState.current
      if (e.metaKey || e.ctrlKey) {
        if (e.key === '=' || e.key === '+') (e.preventDefault(), zoom(1.1))
        if (e.key === '-') (e.preventDefault(), zoom(1 / 1.1))
        if (e.key.toLowerCase() === 'f') (e.preventDefault(), openFind())
        return
      }
      const k = e.key.toLowerCase()
      if (k === '/') return void (e.preventDefault(), openFind())
      if (k === 'k') {
        if (popover)
          return void (copyText(
            popover.sels.map((s) => quoteWithCite({ text: s.text, page: s.page } as Annotation, paperRef.current!)).join(' '),
            'Zitat kopiert',
          ),
          setPopover(null))
        const a = activeId && annosRef.current.find((x) => x.id === activeId)
        if (a && a.type === 'highlight') return onCite(a)
      }

      // Text ist ausgewählt → Tasten wirken auf die Auswahl
      if (popover) {
        if (/^[1-5]$/.test(k)) return void (e.preventDefault(), createHighlights(popover.sels, COLORS[Number(k) - 1].key))
        if (k === 'c' || k === 'enter') return void (e.preventDefault(), highlightAndComment(popover.sels, color))
        if (k === 'escape') return setPopover(null)
      }
      // Markierung ist aktiv → Tasten wirken auf die Markierung
      if (activeId) {
        if (/^[1-5]$/.test(k)) return update(activeId, { color: COLORS[Number(k) - 1].key })
        if (k === 'enter' || k === 'c') return void (e.preventDefault(), focusComment(activeId))
        if (k === 'delete' || k === 'backspace') return remove(activeId)
      }
      if (e.shiftKey && k === 'n') return void (e.preventDefault(), quickNote())
      const tk = TOOLS.find((x) => x.hint.toLowerCase() === k)
      if (tk) setTool(tk.key)
      else if (/^[1-5]$/.test(k)) setColor(COLORS[Number(k) - 1].key)
      else if (k === 'escape') (setActiveId(null), setTool('select'), setHelp(false), setFocus(false))
      else if (k === '+' || k === '=') zoom(1.1)
      else if (k === '-') zoom(1 / 1.1)
      else if (k === 'b') setSidebar((s) => !s)
      else if (k === 'f') setFocus((f) => !f)
      else if (k === 't') setTextMode((t) => !t)
      else if (k === 'd') setPdfDark((d) => !d)
      else if (k === '?') setHelp((h) => !h)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  })

  if (error === 'nofile')
    return (
      <div className="reader-error">
        <h2>{paper?.title}</h2>
        <p>Für dieses Paper ist noch kein PDF hinterlegt.</p>
        <label className="btn primary">
          <Icon name="upload" size={15} /> PDF auswählen
          <input
            type="file"
            accept="application/pdf,.pdf"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0]
              if (!f || !paper) return
              const data = await f.arrayBuffer()
              const meta = await readMeta(data)
              await db.papers.update(paperId, { fileName: f.name, pageCount: meta.pageCount, indexed: false })
              await db.files.put({ id: paperId, data })
              await indexPaper({ ...paper, pageCount: meta.pageCount }, data).catch(() => {})
              location.reload()
            }}
          />
        </label>{' '}
        <button className="btn ghost" onClick={() => go('/')}>
          Zurück
        </button>
      </div>
    )
  if (error)
    return (
      <div className="reader-error">
        {error} <button onClick={() => go('/')}>Zurück</button>
      </div>
    )

  return (
    <div className={'reader' + (sidebar ? ' with-sidebar' : '') + (focus ? ' focus' : '') + (pdfDark ? ' pdf-dark' : '')} style={{ '--side-w': sideW + 'px' } as React.CSSProperties}>
      <header className="toolbar">
        <div className="tb-left">
          <button
            className="btn ghost"
            onClick={() => go(paper?.projectId ? '/project/' + paper.projectId : '/')}
            title="Zurück zum Projekt"
          >
            <Icon name="back" />
          </button>
          <div className="tb-title" title={paper?.title}>
            {paper?.title ?? '…'}
          </div>
        </div>

        <div className="tb-center">
          <div className="seg">
            {TOOLS.map((t) => (
              <button
                key={t.key}
                className={'seg-btn' + (tool === t.key ? ' on' : '')}
                onClick={() => setTool(t.key)}
                title={`${tl(t.label)} (${t.hint})`}
              >
                <Icon name={t.key} />
              </button>
            ))}
          </div>
          {tool === 'select' || tool === 'eraser' ? null : tool === 'pen' ? (
            <div className="swatches">
              {INK_COLORS.map((c) => (
                <button
                  key={c}
                  className={'swatch ink' + (inkColor === c ? ' on' : '')}
                  style={{ background: c }}
                  onClick={() => setInkColor(c)}
                />
              ))}
            </div>
          ) : (
            <div className="swatches">
              {COLORS.map((c, i) => (
                <button
                  key={c.key}
                  className={'swatch' + (color === c.key ? ' on' : '')}
                  style={{ background: c.hex }}
                  onClick={() => setColor(c.key)}
                  title={`${c.label} (${i + 1})`}
                />
              ))}
            </div>
          )}
        </div>

        <div className="tb-right">
          <div className="seg">
            <button className="seg-btn" onClick={() => zoom(1 / 1.1)} title="Verkleinern (−)">
              −
            </button>
            <span className="zoom-val">{Math.round(scale * 100)}%</span>
            <button className="seg-btn" onClick={() => zoom(1.1)} title="Vergrößern (+)">
              +
            </button>
          </div>
          {textMode && (
            <div className="seg">
              <button className="seg-btn" onClick={() => setTvSize((v) => Math.max(14, v - 1))} title="Schrift kleiner">
                A−
              </button>
              <button className="seg-btn" onClick={() => setTvSize((v) => Math.min(28, v + 1))} title="Schrift größer">
                A+
              </button>
            </div>
          )}
          <span className="page-ind">
            {page} / {sizes.length || '–'}
          </span>
          <Menu
            title="Ansicht und mehr"
            label={<Icon name="more" />}
            items={[
              { label: 'Textansicht', kbd: 'T', on: textMode, act: () => setTextMode((t) => !t) },
              { label: 'PDF abdunkeln', kbd: 'D', on: pdfDark, act: () => setPdfDark((d) => !d) },
              { label: 'Fokusmodus', kbd: 'F', on: focus, act: () => setFocus((f) => !f) },
              '-',
              { label: 'PDF herunterladen', href: db.files.url(paperId, true) },
              { label: 'Tastenkürzel', kbd: '?', act: () => setHelp((h) => !h) },
            ]}
          />
          <button className={'icon-btn' + (sidebar ? ' on' : '')} onClick={() => setSidebar((s) => !s)} title="Seitenleiste (B)">
            <Icon name="sidebar" />
          </button>
        </div>
      </header>

      <div className="reader-body">
        <div
          ref={setScrollEl}
          className={`scroller tool-${tool}`}
          onScroll={onScroll}
          onMouseUp={onMouseUp}
          onMouseDown={(e) => {
            if (!(e.target as HTMLElement).closest('.popover')) setPopover(null)
          }}
        >
          {textMode ? (
            <TextView paperId={paperId} annos={annos} activeId={activeId} onActivate={setActiveId} fontSize={tvSize} />
          ) : !doc || !scale ? (
            <div className="loading">PDF wird geladen…</div>
          ) : (
            <div className="pages">
              {sizes.map((s, i) => (
                <PageView
                  key={i}
                  doc={doc}
                  pageNum={i + 1}
                  base={s}
                  scale={scale}
                  annos={byPage.get(i + 1) ?? EMPTY}
                  tool={tool}
                  inkColor={inkColor}
                  activeId={activeId}
                  scrollRoot={scrollEl}
                  onPageClick={onPageClick}
                  onAddStroke={onAddStroke}
                  onErase={remove}
                  onUpdate={update}
                  onDelete={remove}
                  onActivate={setActiveId}
                  onCite={onCite}
                  onAddClip={onAddClip}
                  findQuery={find.open ? find.q : ''}
                />
              ))}
            </div>
          )}
        </div>

        {find.open && (
          <div className="find-bar">
            <Icon name="search" size={15} />
            <input
              ref={findInput}
              autoFocus
              value={find.q}
              placeholder="Im Dokument suchen…"
              onChange={(e) => setFind({ open: true, q: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.preventDefault(), findStep(e.shiftKey ? -1 : 1))
                if (e.key === 'Escape') (e.stopPropagation(), setFind({ open: false, q: '' }))
              }}
            />
            <span className="find-count">
              {find.q.trim().length < 2
                ? ''
                : findPages.length
                  ? `S. ${findPages.slice(0, 8).join(', ')}${findPages.length > 8 ? ' …' : ''}`
                  : 'keine Treffer'}
            </span>
            <button className="icon-btn" title="Vorherige Trefferseite (Shift+Enter)" onClick={() => findStep(-1)}>
              ↑
            </button>
            <button className="icon-btn" title="Nächste Trefferseite (Enter)" onClick={() => findStep(1)}>
              ↓
            </button>
            <button className="icon-btn" title="Schließen (Esc)" onClick={() => setFind({ open: false, q: '' })}>
              ✕
            </button>
          </div>
        )}

        {focus && <div className="focus-hint">Fokusmodus · Esc oder F zum Beenden · Maus nach oben für die Werkzeugleiste</div>}
        {sidebar && paper && (
          <div className="splitter side-splitter" onMouseDown={startSideDrag} onDoubleClick={() => setSideW(360)} title="Ziehen zum Ändern der Breite · Doppelklick: Standard" />
        )}
        {sidebar && paper && (
          <Sidebar paper={paper} annos={annos} doc={doc} activeId={activeId} onJump={jumpTo} onUpdate={update} />
        )}
      </div>

      {popover && (
        <div className="popover" style={{ left: popover.x, top: popover.y }}>
          {COLORS.map((c, i) => (
            <button
              key={c.key}
              className="swatch"
              style={{ background: c.hex }}
              title={`${c.label} (${i + 1})`}
              onClick={() => createHighlights(popover.sels, c.key)}
            >
              <span className="swatch-key">{i + 1}</span>
            </button>
          ))}
          <span className="pop-sep" />
          <button
            className="pop-btn"
            title="Markieren & kommentieren (C / Enter)"
            onClick={() => highlightAndComment(popover.sels, color)}
          >
            <Icon name="comment" /> <span>Kommentar</span>
          </button>
          <button
            className="pop-btn"
            title="Als Zitat mit Beleg kopieren (K)"
            onClick={() => {
              copyText(
                popover.sels.map((s) => quoteWithCite({ text: s.text, page: s.page } as Annotation, paper!)).join(' '),
                'Zitat kopiert',
              )
              setPopover(null)
            }}
          >
            <Icon name="quote" size={15} /> <span>Zitieren</span>
          </button>
          <button
            className="pop-btn"
            title="Nur Text kopieren"
            onClick={() => {
              navigator.clipboard.writeText(popover.sels.map((s) => s.text).join(' '))
              setPopover(null)
            }}
          >
            <Icon name="copy" />
          </button>
        </div>
      )}

      {help && <ShortcutHelp onClose={() => setHelp(false)} />}
    </div>
  )
}

const SHORTCUTS: [string, string][] = [
  ['Text auswählen → 1–5', 'In Farbe markieren'],
  ['Text auswählen → C / Enter', 'Markieren und sofort kommentieren'],
  ['Klick auf Markierung → Enter', 'Kommentar bearbeiten'],
  ['Klick auf Markierung → 1–5', 'Farbe ändern'],
  ['Klick auf Markierung → Entf', 'Markierung löschen'],
  ['Text auswählen → K', 'Als Zitat mit Beleg kopieren, z.B. (Muster et al., 2024, S. 3)'],
  ['Klick auf Markierung → K', 'Markierung zitieren'],
  ['⌘ + F  oder  /', 'Im Dokument suchen (Enter = nächste Trefferseite)'],
  ['Shift + N', 'Notiz zur aktuellen Seite (ohne Klick)'],
  ['N, dann Klick', 'Notiz an genau dieser Stelle'],
  ['⌘ + Enter / Esc', 'Notiz fertig'],
  ['A, dann Rechteck ziehen', 'Ausschnitt: Abbildung, Tabelle oder Formel speichern'],
  ['V · H · P · E', 'Auswählen · Textmarker · Stift · Radierer'],
  ['+ / −', 'Zoom'],
  ['B', 'Seitenleiste ein/aus'],
  ['T', 'Textansicht (Fließtext) ↔ PDF'],
  ['F', 'Fokusmodus'],
  ['D', 'PDF abdunkeln (für den Dunkelmodus)'],
]

function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Tastenkürzel</h2>
        <table className="keys">
          <tbody>
            {SHORTCUTS.map(([k, v]) => (
              <tr key={k}>
                <td>
                  <kbd>{k}</kbd>
                </td>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted">Farben: {COLORS.map((c, i) => `${i + 1} = ${tl(c.label)}`).join(' · ')}</p>
      </div>
    </div>
  )
}
