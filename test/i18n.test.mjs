// Vollständigkeit der Übersetzung: Jeder sichtbare deutsche Text der Oberfläche braucht einen Eintrag im Wörterbuch.
// Auflisten, was fehlt:  node test/i18n.test.mjs --list
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { parseAst } from 'vite'
import { covered, SAME } from '../src/dictionary.ts'

const ATTRS = new Set(['title', 'placeholder', 'aria-label', 'alt', 'label', 'hint'])
const CALLS = new Set(['alert', 'confirm', 'prompt', 'flash', 'copyText', 'setMsg', 'setError', 'setStatus', 'setInfo', 'Error', 't'])
const strings = new Map()

/** Deutsch wirkende Texte zählen überall, auch in Rückgabewerten und Tabellen. */
const GERMAN = /[äöüÄÖÜß]|(^|\s)(der|die|das|und|nicht|ist|ein|eine|einen|mit|von|vom|zum|noch|kein|keine|bitte|oder|aus|nach|bei)(\s|$)/

/** Text ohne eingesetzte Werte: `Seite ${n}` → „Seite {}“ (so steht es auch im Wörterbuch). */
const template = (n) => n.quasis.map((q) => q.value.cooked).join('{}')

function visit(n, file, inText = false) {
  if (!n || typeof n !== 'object') return
  if (Array.isArray(n)) return n.forEach((x) => visit(x, file, inText))
  const add = (s) => {
    const v = s.replace(/\s+/g, ' ').trim()
    if (/[A-Za-zÄÖÜäöüß]{2}|(^|\s)S\./.test(v.replaceAll('{}', ''))) strings.set(v, file) // „S. 3“ (Seite) zählt mit
  }
  switch (n.type) {
    case 'JSXText':
      return add(n.value)
    case 'JSXAttribute': {
      const name = n.name.name
      if (ATTRS.has(name)) return n.value?.type === 'Literal' ? add(n.value.value) : visit(n.value, file, true)
      return visit(n.value, file, false)
    }
    case 'JSXElement': {
      const skip = n.openingElement.attributes.some((a) => a.name?.name === 'data-no-i18n')
      visit(n.openingElement.attributes, file)
      if (!skip) for (const c of n.children) c.type === 'JSXExpressionContainer' ? visit(c.expression, file, true) : visit(c, file)
      return
    }
    case 'JSXExpressionContainer':
      return visit(n.expression, file, inText)
    case 'Literal':
      return typeof n.value === 'string' && (inText || GERMAN.test(n.value)) ? add(n.value) : undefined
    case 'TemplateLiteral':
      if (inText || GERMAN.test(template(n))) add(template(n))
      return visit(n.expressions, file, inText)
    case 'ConditionalExpression':
      visit(n.test, file, false)
      visit(n.consequent, file, inText)
      return visit(n.alternate, file, inText)
    case 'LogicalExpression':
      visit(n.left, file, inText && n.operator !== '&&')
      return visit(n.right, file, inText)
    case 'BinaryExpression':
      visit(n.left, file, inText && n.operator === '+')
      return visit(n.right, file, inText && n.operator === '+')
    case 'CallExpression':
    case 'NewExpression': {
      const name = n.callee.name ?? n.callee.property?.name
      if (name === 't' || name === 'tl') return // übersetzt sich selbst
      visit(n.callee, file, false)
      return visit(n.arguments, file, CALLS.has(name))
    }
    case 'MemberExpression':
      return visit(n.object, file, false)
    case 'Property':
      return visit(n.value, file, inText || ['label', 'title', 'hint', 'desc', 'text', 'name'].includes(n.key?.name) || /[ÄÖÜäöüß]/.test(n.value?.value ?? ''))
    case 'ArrayExpression':
      return n.elements.forEach((e) => visit(e, file, inText || (e?.type === 'Literal' && /[ÄÖÜäöüß]|[a-z] [a-z]/.test(e.value))))
  }
  for (const [k, v] of Object.entries(n)) if (k !== 'type' && k !== 'key' && v && typeof v === 'object') visit(v, file, false)
}

for (const f of readdirSync('src')) {
  if (!/\.tsx?$/.test(f) || ['i18n.tsx', 'dictionary.ts', 'lang.ts'].includes(f)) continue
  visit(parseAst(readFileSync('src/' + f, 'utf8'), { lang: f.endsWith('x') ? 'tsx' : 'ts' }), f)
}
const missing = [...strings].filter(([s]) => !covered(s) && !SAME.has(s))

if (process.argv.includes('--list')) {
  for (const [s, f] of missing) console.log(`${f}\t${s}`)
  console.error(`${missing.length} von ${strings.size} fehlen`)
} else
  test('jeder Text der Oberfläche ist übersetzt', () => {
    assert.ok(strings.size > 300, 'Texte werden gefunden')
    assert.deepEqual(missing.map(([s, f]) => `${f}: ${s}`), [])
  })
