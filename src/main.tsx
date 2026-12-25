import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { applyLang, currentLang } from './i18n'
import { isLang } from './lang'
import { useLiveQuery } from './live'
import './styles.css'
import './ThemeSwitch' // Design (hell/dunkel) vor dem ersten Rendern setzen

/** Beim Sprachwechsel einmal neu aufbauen: Zitate, Datumsangaben und Vorlagen hängen an der Sprache. */
function Root() {
  const [l, setL] = useState(currentLang())
  useEffect(() => {
    const on = () => setL(currentLang())
    addEventListener('pw-lang', on)
    return () => removeEventListener('pw-lang', on)
  }, [])
  // Der Server merkt sich die Sprache; so kommt auch ein Wechsel durch einen Agenten hier an
  const saved = useLiveQuery(() => fetch('/api/settings').then((r) => r.json() as Promise<{ lang: string | null }>))
  useEffect(() => {
    if (!saved) return
    if (!isLang(saved.lang)) return applyLang(currentLang())
    if (saved.lang === currentLang()) return
    applyLang(saved.lang, false)
    dispatchEvent(new Event('pw-lang'))
  }, [saved])
  return <App key={l} />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)

applyLang(currentLang(), false) // Sprache auch in Reader/Import-Seite (ohne Seitenleiste) anwenden
