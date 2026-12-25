import { citeInline, citeKey } from './cite'
import type { Paper } from './db'
import { t } from './lang.ts'

/**
 * Bestehenden Text nach LaTeX übernehmen: Markdown, Word (über HTML), Klartext.
 * Kurzzitate im Format der App – „(Muster et al., 2024, S. 3)“ – werden zu \citep[S.~3]{key}.
 */

export const texEscape = (s: string) =>
  s
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}')
    .replace(/„|“|"(?=\w)/g, (q) => (q === '„' ? '\\glqq{}' : q === '“' ? '\\grqq{}' : '"'))

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Kurzzitate (bereits LaTeX-escaped) → \citep. */
export function citesToTex(tex: string, papers: Paper[]) {
  let out = tex
  for (const p of papers) {
    const short = texEscape(citeInline(p).slice(1, -1)) // "Muster et al., 2024"
    const re = new RegExp('\\(' + reEsc(short) + '(?:, (?:S|pp?)\\. ?(\\d+(?:\\s*[–-]\\s*\\d+)?))?\\)', 'g')
    out = out.replace(re, (_m, page) => (page ? `\\citep[${t('S.', 'p.')}~${page.replace(/\s*[–-]\s*/, '--')}]{${citeKey(p)}}` : `\\citep{${citeKey(p)}}`))
  }
  return out
}

/** Inline-Markdown (fett, kursiv, Code, Links) in bereits escaptem Text umsetzen. */
function inlineMd(s: string) {
  return s
    .replace(/\*\*(.+?)\*\*/g, '\\textbf{$1}')
    .replace(/(^|[^\\*])\*(?!\s)(.+?)\*/g, '$1\\emph{$2}')
    .replace(/`([^`]+)`/g, '\\texttt{$1}')
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, (_m, t, u) => `\\href{${u.replace(/\\([&%$#_{}])/g, '$1')}}{${t}}`)
}

const SECTION = ['section', 'subsection', 'subsubsection', 'paragraph']

/** Markdown oder Klartext → LaTeX. Erkennt Überschriften (#, oder "1.2 Titel"), Listen, Zitate, Absätze. */
export function markdownToLatex(md: string, papers: Paper[] = []): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let list: 'itemize' | 'enumerate' | null = null
  let quote = false
  const closeList = () => {
    if (list) out.push(`\\end{${list}}`)
    list = null
  }
  const closeQuote = () => {
    if (quote) out.push('\\end{quote}')
    quote = false
  }
  for (const raw of lines) {
    const line = raw.trimEnd()
    const h = /^(#{1,4})\s+(.*)$/.exec(line) ?? /^(\d+(?:\.\d+){0,2})\.?\s+([A-ZÄÖÜ].{2,80})$/.exec(line)
    if (h && !/[.:]$/.test(h[2])) {
      closeList()
      closeQuote()
      const level = h[1].startsWith('#') ? h[1].length - 1 : h[1].split('.').length - 1
      out.push('', `\\${SECTION[Math.min(level, 3)]}{${inlineMd(texEscape(h[2].trim()))}}`, '')
      continue
    }
    const ul = /^\s*[-*•]\s+(.*)$/.exec(line)
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (ul || ol) {
      closeQuote()
      const kind = ul ? 'itemize' : 'enumerate'
      if (list !== kind) {
        closeList()
        out.push(`\\begin{${kind}}`)
        list = kind
      }
      out.push(`  \\item ${inlineMd(texEscape((ul ?? ol)![1]))}`)
      continue
    }
    const q = /^>\s?(.*)$/.exec(line)
    if (q) {
      closeList()
      if (!quote) out.push('\\begin{quote}')
      quote = true
      out.push(inlineMd(texEscape(q[1])))
      continue
    }
    if (!line.trim()) {
      closeList()
      closeQuote()
      out.push('')
      continue
    }
    closeList()
    closeQuote()
    out.push(inlineMd(texEscape(line)))
  }
  closeList()
  closeQuote()
  return citesToTex(out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n', papers)
}

/** Word-Dokument (über mammoth als HTML) → LaTeX. Bilder werden als Dateien zurückgegeben. */
export function htmlToLatex(html: string, papers: Paper[] = [], imgPrefix = 'abbildungen/word'): { tex: string; images: { path: string; data: Uint8Array }[] } {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const images: { path: string; data: Uint8Array }[] = []
  const conv = (n: Node): string => {
    if (n.nodeType === Node.TEXT_NODE) return texEscape(n.textContent ?? '')
    if (!(n instanceof HTMLElement)) return ''
    const inner = () => [...n.childNodes].map(conv).join('')
    switch (n.tagName.toLowerCase()) {
      case 'h1':
        return `\n\\section{${inner().trim()}}\n\n`
      case 'h2':
        return `\n\\subsection{${inner().trim()}}\n\n`
      case 'h3':
        return `\n\\subsubsection{${inner().trim()}}\n\n`
      case 'h4':
      case 'h5':
        return `\n\\paragraph{${inner().trim()}}\n\n`
      case 'p':
        return `${inner().trim()}\n\n`
      case 'strong':
      case 'b':
        return `\\textbf{${inner()}}`
      case 'em':
      case 'i':
        return `\\emph{${inner()}}`
      case 'u':
        return `\\underline{${inner()}}`
      case 'sup':
        return `\\textsuperscript{${inner()}}`
      case 'sub':
        return `\\textsubscript{${inner()}}`
      case 'br':
        return '\\\\\n'
      case 'a': {
        const href = n.getAttribute('href') ?? ''
        if (href.startsWith('#')) return inner() // Fußnoten-Anker
        return href ? `\\href{${href.replace(/([%#_&])/g, '\\$1')}}{${inner()}}` : inner()
      }
      case 'ul':
        return `\\begin{itemize}\n${[...n.children].map((li) => `  \\item ${[...li.childNodes].map(conv).join('').trim()}`).join('\n')}\n\\end{itemize}\n\n`
      case 'ol':
        return `\\begin{enumerate}\n${[...n.children].map((li) => `  \\item ${[...li.childNodes].map(conv).join('').trim()}`).join('\n')}\n\\end{enumerate}\n\n`
      case 'blockquote':
        return `\\begin{quote}\n${inner().trim()}\n\\end{quote}\n\n`
      case 'table': {
        const rows = [...n.querySelectorAll('tr')].map((tr) => [...tr.children].map((td) => [...td.childNodes].map(conv).join('').trim()))
        const cols = Math.max(1, ...rows.map((r) => r.length))
        return `\\begin{table}[ht]\n\\centering\n\\begin{tabular}{${'l'.repeat(cols)}}\n\\toprule\n${rows.map((r, i) => r.join(' & ') + ' \\\\' + (i === 0 ? '\n\\midrule' : '')).join('\n')}\n\\bottomrule\n\\end{tabular}\n\\end{table}\n\n`
      }
      case 'img': {
        const src = n.getAttribute('src') ?? ''
        const m = /^data:image\/(png|jpe?g|gif);base64,(.*)$/.exec(src)
        if (!m) return ''
        const path = `${imgPrefix}-${images.length + 1}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`
        images.push({ path, data: Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)) })
        return `\n\\begin{figure}[ht]\n\\centering\n\\includegraphics[width=0.8\\linewidth]{${path}}\n\\caption{${texEscape(n.getAttribute('alt') ?? '')}}\n\\end{figure}\n\n`
      }
      default:
        return inner()
    }
  }
  const tex = [...doc.body.childNodes].map(conv).join('').replace(/\n{3,}/g, '\n\n').trim() + '\n'
  return { tex: citesToTex(tex, papers), images }
}

export const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'kapitel'

/** \input{…} für neue Kapitel in main.tex einfügen (vor dem Literaturverzeichnis), falls noch nicht vorhanden. */
export function addInputs(main: string, paths: string[]) {
  let out = main
  for (const p of paths) {
    const ref = p.replace(/\.tex$/, '')
    if (out.includes(`\\input{${ref}}`) || out.includes(`\\include{${ref}}`)) continue
    const at = out.search(/\\bibliographystyle|\\bibliography\{|\\printbibliography|\\end\{document\}/)
    const line = `\\input{${ref}}\n`
    out = at === -1 ? out + line : out.slice(0, at) + line + (out[at - 1] === '\n' ? '' : '\n') + out.slice(at)
  }
  return out
}
