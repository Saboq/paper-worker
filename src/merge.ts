/**
 * Drei-Wege-Zusammenführung für gleichzeitiges Schreiben – etwa App und Agent – im Notizbuch, Steckbrief oder LaTeX.
 * base = Stand, von dem aus ich geschrieben habe; mine = meine Fassung; theirs = was inzwischen gespeichert ist.
 * Läuft auf dem Server (beim Speichern) und in der App (für die Konfliktanzeige).
 */

import { t } from './lang.ts'

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Zu jeder Zeile von a: Index der passenden Zeile in b (längste gemeinsame Teilfolge) oder -1. */
function match(a: string[], b: string[]): number[] {
  const n = a.length
  const m = b.length
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const out = new Array<number>(n).fill(-1)
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i] === b[j]) out[i++] = j++
    else if (L[i + 1][j] >= L[i][j + 1]) i++
    else j++
  }
  return out
}

export const MINE = () => t('Deine Fassung', 'Your version')
export const THEIRS = () => t('Andere Fassung', 'Other version')

/**
 * Zeilenweise zusammenführen (wie diff3). ok=false heißt: dieselbe Stelle wurde verschieden geändert;
 * text enthält dann beide Fassungen mit deutlichen Markierungen.
 */
export function mergeText(base: string, mine: string, theirs: string): { ok: boolean; text: string } {
  if (mine === theirs || theirs === base) return { ok: true, text: mine }
  if (mine === base) return { ok: true, text: theirs }
  const B = base.split('\n')
  const A = mine.split('\n')
  const T = theirs.split('\n')
  if (B.length * Math.max(A.length, T.length) > 4_000_000) return { ok: false, text: markers(mine, theirs) } // zu groß zum Vergleichen
  const ma = match(B, A)
  const mt = match(B, T)
  const out: string[] = []
  let ok = true
  let ia = 0
  let it = 0
  let ib = 0
  const flush = (eb: number, ea: number, et: number) => {
    const b = B.slice(ib, eb)
    const a = A.slice(ia, ea)
    const t = T.slice(it, et)
    if (same(a, t) || same(t, b)) out.push(...a)
    else if (same(a, b)) out.push(...t)
    else if (!b.length) out.push(...a, ...t) // beide haben an derselben Stelle nur Neues eingefügt: beides behalten
    else {
      ok = false
      out.push(...markers(a.join('\n'), t.join('\n')).split('\n'))
    }
  }
  for (let i = 0; i < B.length; i++) {
    // Ankerzeile: in beiden Fassungen unverändert vorhanden
    if (ma[i] < ia || mt[i] < it || ma[i] === -1 || mt[i] === -1) continue
    flush(i, ma[i], mt[i])
    out.push(B[i])
    ib = i + 1
    ia = ma[i] + 1
    it = mt[i] + 1
  }
  flush(B.length, A.length, T.length)
  return { ok, text: out.join('\n') }
}

const markers = (mine: string, theirs: string) => `<<<<<<< ${MINE()}\n${mine}\n=======\n${theirs}\n>>>>>>> ${THEIRS()}`

/**
 * Einen gespeicherten Wert zusammenführen. Objekte (z. B. der Steckbrief) Feld für Feld,
 * Texte zeilenweise, alles andere nur, wenn höchstens eine Seite es geändert hat.
 * conflicts nennt die Pfade, an denen beide Seiten dieselbe Stelle verschieden geändert haben.
 */
export function mergeValue(base: unknown, mine: unknown, theirs: unknown, path = ''): { value: unknown; conflicts: string[] } {
  // Auf dem Server (noch) gar nicht vorhanden – etwa ein Steckbrief, den nie jemand ausgefüllt hat: kein Konflikt möglich
  if (theirs === undefined) return { value: mine, conflicts: [] }
  if (same(mine, theirs) || same(theirs, base)) return { value: mine, conflicts: [] }
  if (same(mine, base)) return { value: theirs, conflicts: [] }
  if (isObj(base) && isObj(mine) && isObj(theirs)) {
    const value: Record<string, unknown> = { ...theirs }
    const conflicts: string[] = []
    for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs), ...Object.keys(base)])) {
      const r = mergeValue(base[k], mine[k], theirs[k], path ? `${path}.${k}` : k)
      if (r.value === undefined) delete value[k]
      else value[k] = r.value
      conflicts.push(...r.conflicts)
    }
    return { value, conflicts }
  }
  if (typeof base === 'string' && typeof mine === 'string' && typeof theirs === 'string') {
    const r = mergeText(base, mine, theirs)
    return r.ok ? { value: r.text, conflicts: [] } : { value: theirs, conflicts: [path] }
  }
  return { value: theirs, conflicts: [path] }
}

const getPath = (v: unknown, path: string[]): unknown => path.reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), v)
function setPath(v: unknown, path: string[], x: unknown): unknown {
  if (!path.length) return x
  const o = isObj(v) ? { ...v } : {}
  o[path[0]] = setPath(o[path[0]], path.slice(1), x)
  return o
}

/**
 * Konflikt auflösen. Alles ohne Konflikt wird zusammengeführt; an den Konfliktstellen gilt
 * 'theirs' die andere Fassung, 'mine' die eigene, 'both' beide Texte markiert untereinander.
 * key = Feldname, unter dem die Werte stehen (die Konfliktpfade beginnen damit).
 */
export function resolveValue(key: string, base: unknown, mine: unknown, theirs: unknown, how: 'theirs' | 'mine' | 'both'): unknown {
  const r = mergeValue(base, mine, theirs, key)
  let value = r.value
  for (const p of r.conflicts) {
    const rest = p.split('.').slice(1)
    const m = getPath(mine, rest)
    const t = getPath(theirs, rest)
    const b = getPath(base, rest)
    const pick = how === 'mine' ? m : how === 'theirs' ? t : typeof m === 'string' && typeof t === 'string' ? mergeText(typeof b === 'string' ? b : '', m, t).text : m
    value = setPath(value, rest, pick)
  }
  return value
}
