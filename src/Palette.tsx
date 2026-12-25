import { useEffect, useMemo, useState } from 'react'
import { go } from './App'
import { db } from './db'
import { useLiveQuery } from './live'
import { openAtHit } from './SearchView'

/** ⌘K / Strg+K von überall: Aktionen, Papers, Projekte und Treffer im Volltext. */
export const openPalette = () => dispatchEvent(new Event('pw-palette'))

interface Item {
  key: string
  label: string
  kind: string
  run: () => void
}
type Hits = { results: { paperId: string; pages: { page: number; snippets: { t: string; hit?: boolean }[][] }[] }[] }

export default function Palette() {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = () => setOpen(true)
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return
      e.preventDefault()
      e.stopPropagation()
      setOpen((o) => !o)
    }
    addEventListener('pw-palette', show)
    addEventListener('keydown', key, true)
    return () => {
      removeEventListener('pw-palette', show)
      removeEventListener('keydown', key, true)
    }
  }, [])
  return open ? <Box close={() => setOpen(false)} /> : null
}

function Box({ close }: { close: () => void }) {
  const papers = useLiveQuery(() => db.papers.toArray(), []) ?? []
  const projects = useLiveQuery(() => db.projects.orderBy('createdAt').toArray(), []) ?? []
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<Hits['results']>([])
  const [at, setAt] = useState(0)
  const ql = q.trim().toLowerCase()

  useEffect(() => {
    setAt(0)
    setHits([])
    if (ql.length < 3) return
    let stale = false
    const t = setTimeout(async () => {
      const r = await fetch('/api/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q, paperIds: [] }) })
      if (r.ok && !stale) setHits(((await r.json()) as Hits).results)
    }, 200)
    return () => {
      stale = true
      clearTimeout(t)
    }
  }, [ql]) // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo<Item[]>(() => {
    const match = (s: string) => ql.split(/\s+/).every((w) => s.toLowerCase().includes(w))
    const page = (label: string, path: string, kind = 'Gehe zu'): Item => ({ key: path, label, kind, run: () => go(path) })
    const pages = [
      page('Start', '/'),
      page('Alle Papers', '/papers'),
      page('Heute lernen', '/learn'),
      page('Volltextsuche', '/search'),
      ...projects.map((p) => page(p.name, '/project/' + p.id, 'Projekt')),
    ].filter((i) => !ql || match(i.label))
    const found = papers
      .filter((p) => ql && match(`${p.title} ${p.authors} ${p.year}`))
      .slice(0, 6)
      .map((p) => page(p.title, '/paper/' + p.id, p.year || 'Paper'))
    const text = hits.slice(0, 5).flatMap((h) => {
      const title = papers.find((p) => p.id === h.paperId)?.title
      const first = h.pages[0]
      const snippet = first?.snippets[0]
      if (!title || !snippet) return []
      const term = snippet.find((s) => s.hit)?.t ?? q
      return [{ key: 'hit' + h.paperId, label: snippet.map((s) => s.t).join(''), kind: `S. ${first.page} · ${title.slice(0, 28)}`, run: () => openAtHit(h.paperId, term, first.page) }]
    })
    return [...found, ...pages, ...text]
  }, [ql, papers, projects, hits]) // eslint-disable-line react-hooks/exhaustive-deps

  const run = (i?: Item) => {
    if (!i) return
    close()
    i.run()
  }

  return (
    <div className="pal-back" onClick={close}>
      <div className="pal" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          placeholder="Paper, Textstelle oder Aktion suchen…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Escape') close()
            if (e.key === 'Enter') run(items[at])
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setAt((n) => (n + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % Math.max(1, items.length))
            }
          }}
        />
        <ul>
          {items.map((i, n) => (
            <li key={i.key} ref={n === at ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined} className={n === at ? 'on' : ''} onMouseMove={() => setAt(n)} onClick={() => run(i)}>
              <span className="ellipsis">{i.label}</span>
              <small>{i.kind}</small>
            </li>
          ))}
          {!items.length && <li className="muted">Nichts gefunden</li>}
        </ul>
      </div>
    </div>
  )
}
