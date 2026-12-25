import { useState } from 'react'
import { translate } from './dictionary'
import { lang, setLang, type Lang } from './lang'

/**
 * Zweisprachige Oberfläche (Deutsch/Englisch) als Übersetzungsschicht:
 * deutsche UI-Texte werden live durch Englisch ersetzt (Textknoten, Platzhalter, Tooltips, Dialoge).
 * Eigene Inhalte (Titel, Notizen, PDF-Text, LaTeX) werden nie verändert.
 */

setLang((localStorage.getItem('pw-lang') as Lang) || (navigator.language.startsWith('de') ? 'de' : 'en'))
const SKIP = 'textarea, input, .cm-editor, .textLayer, .textview, .tb-title, .card h3, .authors, .sb-quote, .sb-comment, .mcard-quote, .hit-title, .snippet, .node-title, [data-no-i18n]'
// Deutscher Text und die zuletzt eingesetzte Übersetzung. Steht etwas anderes da, hat React den Text geändert.
type Pair = { de: string; en: string }
const originals = new WeakMap<Node, Pair>()
const attrOrig = new WeakMap<Element, Record<string, Pair>>()

/** Übersetzt und behält den Leerraum am Rand (er trennt Textstücke voneinander). */
function tr(s: string): string | null {
  const out = translate(s)
  return out === null ? null : s.match(/^\s*/)![0] + out + s.match(/\s*$/)![0]
}

function translateNode(n: Node) {
  if (n.nodeType === Node.TEXT_NODE) {
    const el = n.parentElement
    if (!el || el.closest(SKIP)) return
    const old = originals.get(n)
    const now = n.nodeValue ?? ''
    const base = old && now === old.en ? old.de : now
    if (lang() === 'en') {
      const out = tr(base)
      if (out !== null && n.nodeValue !== out) {
        originals.set(n, { de: base, en: out })
        n.nodeValue = out
      }
    } else if (now !== base) n.nodeValue = base
    return
  }
  if (n instanceof Element) {
    if (n.matches('.cm-editor, .textLayer, .textview')) return
    for (const a of ['placeholder', 'title', 'aria-label']) {
      const v = n.getAttribute(a)
      if (v === null) continue
      const store = attrOrig.get(n) ?? {}
      const base = store[a] && v === store[a].en ? store[a].de : v
      const want = lang() === 'en' ? (tr(base) ?? base) : base
      if (v !== want) {
        if (lang() === 'en') store[a] = { de: base, en: want }
        attrOrig.set(n, store)
        n.setAttribute(a, want)
      }
    }
    if (!n.matches('textarea')) n.childNodes.forEach(translateNode) // Eingaben nie übersetzen, nur den Platzhalter
  }
}

let observer: MutationObserver | null = null
export function applyLang(l: Lang, tellServer = true) {
  setLang(l)
  localStorage.setItem('pw-lang', l)
  // Der Server schreibt Berichte, Fehlermeldungen und Agenten-Texte in derselben Sprache
  if (tellServer) fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: l }) }).catch(() => {})
  document.documentElement.lang = l
  translateNode(document.body)
  observer ??= new MutationObserver((ms) => {
    observer!.disconnect()
    for (const m of ms) {
      if (m.type === 'characterData') translateNode(m.target)
      else if (m.type === 'attributes') translateNode(m.target)
      else m.addedNodes.forEach(translateNode)
    }
    observer!.observe(document.body, OPTS)
  })
  observer.observe(document.body, OPTS)
}
const OPTS = { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['placeholder', 'title', 'aria-label'] }

// Bestätigungs-/Eingabedialoge ebenfalls übersetzen
const wrap = <T extends (msg?: string, ...r: string[]) => unknown>(f: T) =>
  ((msg?: string, ...r: string[]) => f(lang() === 'en' && msg ? (tr(msg) ?? msg) : msg, ...r)) as T
window.confirm = wrap(window.confirm.bind(window))
window.alert = wrap(window.alert.bind(window))
window.prompt = wrap(window.prompt.bind(window))

export const currentLang = lang

/** DE/EN-Umschalter (neben Hell/Dunkel). */
export function LangSwitch() {
  const [l, setL] = useState<Lang>(lang())
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Sprache / Language" data-no-i18n>
      {(['de', 'en'] as Lang[]).map((k) => (
        <button key={k} className={l === k ? 'on' : ''} onClick={() => {
            setL(k)
            applyLang(k)
            dispatchEvent(new Event('pw-lang')) // Zitate, Daten und Beispiele neu aufbauen
          }} role="radio" aria-checked={l === k}>
          {k === 'de' ? 'Deutsch' : 'English'}
        </button>
      ))}
    </div>
  )
}
