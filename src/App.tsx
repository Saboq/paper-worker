import { useEffect, useState } from 'react'
import Library, { type View } from './Library'
import Palette from './Palette'
import Reader from './Reader'
import { WebImportPage } from './WebImport'

/**
 * Minimaler Hash-Router:
 *   #/                     → Startseite
 *   #/papers               → alle Papers
 *   #/unsorted             → Papers ohne Projekt
 *   #/search               → Volltextsuche über alle Papers
 *   #/project/<id>[/<view>] → Projekt (siehe VIEWS)
 *   #/paper/<id>           → Reader
 */
function useHash() {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const on = () => setHash(location.hash)
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  return hash
}

/** Esc schließt den obersten Dialog – wie ein Klick daneben. */
function useEscape() {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) [...document.querySelectorAll<HTMLElement>('.modal-back')].at(-1)?.click()
    }
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [])
}

const VIEWS: View[] = ['papers', 'matrix', 'graphics', 'highlights', 'search', 'map', 'refs', 'latex', 'plan', 'notebook']

export default function App() {
  useEscape()
  return (
    <>
      <Route />
      <Palette />
    </>
  )
}

function Route() {
  const hash = useHash()
  if (hash.startsWith('#/import?')) return <WebImportPage />
  const paper = hash.match(/^#\/paper\/([\w-]+)/)
  if (paper) return <Reader key={paper[1]} paperId={paper[1]} />
  const proj = hash.match(/^#\/project\/([\w-]+)(?:\/(\w+))?/)
  if (proj) {
    const view = VIEWS.includes(proj[2] as View) ? (proj[2] as View) : 'papers'
    return <Library scope={proj[1]} view={view} />
  }
  if (hash.startsWith('#/unsorted')) return <Library scope="none" view="papers" />
  if (hash.startsWith('#/learn')) return <Library scope="all" view="learn" />
  if (hash.startsWith('#/search')) return <Library scope="all" view="search" />
  if (hash.startsWith('#/papers')) return <Library scope="all" view="papers" />
  return <Library scope="all" view="home" />
}

export const go = (path: string) => {
  location.hash = path
}

/** Öffnet ein Paper; wo der Browser es kann, wächst die angeklickte Karte in den Reader hinein. */
export function openPaper(id: string, from?: Element | null) {
  const doc = document as Document & { startViewTransition?: (cb: () => Promise<void>) => unknown }
  if (!doc.startViewTransition || !from || matchMedia('(prefers-reduced-motion: reduce)').matches) return go('/paper/' + id)
  ;(from as HTMLElement).style.viewTransitionName = 'paper'
  doc.startViewTransition(
    () =>
      new Promise<void>((done) => {
        // fertig, sobald der Reader im DOM steht – spätestens nach 400 ms
        const watch = new MutationObserver(() => document.querySelector('.reader') && finish())
        const timer = setTimeout(() => finish(), 400)
        const finish = () => {
          watch.disconnect()
          clearTimeout(timer)
          done()
        }
        watch.observe(document.getElementById('root')!, { childList: true, subtree: true })
        go('/paper/' + id)
      }),
  )
}
