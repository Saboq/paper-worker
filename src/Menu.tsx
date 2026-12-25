import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import Icon from './Icon'

export type MenuItem =
  | { label: string; icon?: string; hint?: string; kbd?: string; on?: boolean; danger?: boolean; href?: string; act?: () => void }
  | { head: string }
  | '-'

/** Das eine Klappmenü der App: Klick daneben oder Esc schließt, Pfeiltasten wandern durch die Einträge. */
export default function Menu({ label, title, items, className = 'icon-btn', align = 'right' }: { label: ReactNode; title?: string; items: MenuItem[]; className?: string; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false)
  const [up, setUp] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const pop = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open || !pop.current) return setUp(false)
    const r = pop.current.getBoundingClientRect()
    setUp(r.bottom > innerHeight - 8 && r.height < r.top)
  }, [open])
  useEffect(() => {
    if (!open) return
    const outside = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    // In der Fang-Phase: Esc schließt nur das Menü, nicht zugleich den Dialog oder die Auswahl darunter
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(false)
      box.current?.querySelector('button')?.focus()
    }
    addEventListener('mousedown', outside)
    addEventListener('keydown', esc, true)
    return () => {
      removeEventListener('mousedown', outside)
      removeEventListener('keydown', esc, true)
    }
  }, [open])

  const onKey = (e: React.KeyboardEvent) => {
    if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      e.stopPropagation()
      const all = [...(pop.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])]
      const at = all.indexOf(document.activeElement as HTMLElement)
      all[(at + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus()
    }
  }

  return (
    <div className="menu" ref={box} onKeyDown={onKey} onClick={(e) => e.stopPropagation()}>
      <button className={className + (open ? ' on' : '')} title={title} aria-label={title} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && (
        <div className={`menu-pop ${align}${up ? ' up' : ''}`} role="menu" ref={pop}>
          {items.map((it, i) => {
            if (it === '-') return <hr key={i} />
            if ('head' in it) return <div key={i} className="menu-head">{it.head}</div>
            const body = (
              <Fragment>
                {it.icon && <Icon name={it.icon} size={16} />}
                <span>
                  {it.label}
                  {it.hint && <small>{it.hint}</small>}
                </span>
                {it.on && <Icon name="check" size={15} />}
                {it.kbd && <kbd>{it.kbd}</kbd>}
              </Fragment>
            )
            const cls = 'menu-item' + (it.danger ? ' danger' : '')
            return it.href ? (
              <a key={i} role="menuitem" className={cls} href={it.href} onClick={() => setOpen(false)}>
                {body}
              </a>
            ) : (
              <button
                key={i}
                role="menuitem"
                className={cls}
                onClick={() => {
                  setOpen(false)
                  it.act?.()
                }}
              >
                {body}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
