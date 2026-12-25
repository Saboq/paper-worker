import Icon from './Icon'
import Menu from './Menu'

/** Wenige Haupt-Tabs, der Rest unter „Mehr“. Ist dort etwas geöffnet, steht es als zusätzlicher Tab daneben. */
export default function Tabs<K extends string>({ tabs, main, value, onChange, className }: { tabs: [K, string, string][]; main: number; value: K; onChange: (k: K) => void; className: string }) {
  const rest = tabs.slice(main)
  const shown = [...tabs.slice(0, main), ...rest.filter(([k]) => k === value)]
  return (
    <nav className={className}>
      {shown.map(([k, label]) => (
        <button key={k} className={'tab' + (value === k ? ' on' : '')} aria-current={value === k ? 'page' : undefined} onClick={() => onChange(k)}>
          {label}
        </button>
      ))}
      {rest.length > 0 && (
        <Menu
          className="tab"
          align={className === 'side-tabs' ? 'right' : 'left'}
          label={
            <>
              Mehr <Icon name="down" size={13} />
            </>
          }
          items={rest.map(([k, label, icon]) => ({ label, icon, on: k === value, act: () => onChange(k) }))}
        />
      )}
    </nav>
  )
}
