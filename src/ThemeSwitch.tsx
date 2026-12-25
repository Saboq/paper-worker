import { useEffect, useState } from 'react'

export type Theme = 'system' | 'light' | 'dark'

/** Design anwenden: "system" folgt der Einstellung des Betriebssystems. */
export function applyTheme(t: Theme) {
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}
export const savedTheme = (): Theme => (localStorage.getItem('pw-theme') as Theme) || 'system'

// beim Laden sofort anwenden (kein Aufblitzen) und auf Systemwechsel reagieren
applyTheme(savedTheme())
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(savedTheme()))

export default function ThemeSwitch() {
  const [t, setT] = useState<Theme>(savedTheme)
  useEffect(() => {
    localStorage.setItem('pw-theme', t)
    applyTheme(t)
  }, [t])
  const opts: [Theme, string][] = [
    ['light', 'Hell'],
    ['dark', 'Dunkel'],
    ['system', 'Auto'],
  ]
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Design">
      {opts.map(([k, label]) => (
        <button key={k} className={t === k ? 'on' : ''} onClick={() => setT(k)} role="radio" aria-checked={t === k}>
          {label}
        </button>
      ))}
    </div>
  )
}
