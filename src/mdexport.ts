/**
 * Markdown-Berichte (rein, ohne Datenzugriff) – gemeinsam genutzt von Browser-Export und MCP-Server.
 * Importe mit .ts-Endung, damit Node die Datei direkt ausführen kann.
 */
import { citeInline, citeKey, fullReference, quoted } from './cite.ts'
import { tl } from './dictionary.ts'
import { t } from './lang.ts'
import { COLORS } from './colors.ts'
import { BRIEF_SCHEMA, LINK_TYPES, normalizePaper, type Annotation, type Paper, type PaperLink, type Project } from './model.ts'

export const BRIEF_LABELS: [keyof Paper['brief'], string][] = BRIEF_SCHEMA.map((f) => [f.key, f.label])

export function paperToMarkdown(raw: Paper, annos: Annotation[]): string {
  const p = normalizePaper(raw)
  const out: string[] = []
  out.push(`# ${p.title}`)
  out.push(`*${fullReference(p)}*`, '', `${t('Zitierschlüssel', 'Citation key')}: \`${citeKey(p)}\``)
  if (p.tags.length) out.push(`Tags: ${p.tags.map((x) => '#' + x).join(' ')}`)
  out.push('')

  const brief = BRIEF_LABELS.filter(([k]) => p.brief[k].trim())
  if (brief.length) {
    out.push(t('## Steckbrief', '## Summary'), '')
    for (const [k, label] of brief) out.push(`**${tl(label)}:** ${p.brief[k].trim()}`, '')
  }

  const hl = annos.filter((a) => a.type === 'highlight').sort(byPage)
  for (const c of COLORS) {
    const group = hl.filter((a) => a.color === c.key)
    if (!group.length) continue
    out.push(`## ${tl(c.label)}`, '')
    for (const a of group) {
      out.push(`> ${quoted((a.text ?? '').replace(/\s+/g, ' ').trim())} ${citeInline(p, a.page)}`)
      if (a.comment?.trim()) out.push('', `  → ${a.comment.trim()}`)
      out.push('')
    }
  }

  const clips = annos.filter((a) => a.type === 'clip').sort(byPage)
  if (clips.length) {
    out.push(t('## Abbildungen, Tabellen & Formeln', '## Figures, tables & equations'), '')
    for (const c of clips) out.push(`- ${c.caption || t('Ausschnitt', 'Clip')} ${citeInline(p, c.page)}${c.comment?.trim() ? ` – ${c.comment.trim()}` : ''}`)
    out.push('')
  }

  const notes = annos.filter((a) => a.type === 'note' && a.comment?.trim()).sort(byPage)
  if (notes.length) {
    out.push(t('## Randnotizen', '## Margin notes'), '')
    for (const n of notes) out.push(`- ${t('S.', 'p.')} ${n.page}: ${n.comment!.trim()}`)
    out.push('')
  }
  return out.join('\n')
}

const byPage = (a: Annotation, b: Annotation) =>
  a.page - b.page || (a.rects?.[0]?.y ?? a.pos?.y ?? 0) - (b.rects?.[0]?.y ?? b.pos?.y ?? 0)

/** Projekt-Export: Notizbuch + Vergleichstabelle + alle Paper-Steckbriefe & Markierungen. */
export function projectMarkdown(project: Project, rawPapers: Paper[], annosOf: (paperId: string) => Annotation[], allLinks: PaperLink[]): string {
  const papers = rawPapers.map(normalizePaper).sort((a, b) => (a.year || '9999').localeCompare(b.year || '9999'))
  const out: string[] = [`# ${project.name}`]
  if (project.description) out.push('', project.description)
  if (project.notebook.trim()) out.push('', t('## Notizbuch', '## Notebook'), '', project.notebook.trim())

  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, '<br>').trim() || '–'
  out.push('', t('## Vergleich', '## Comparison'), '')
  out.push('| Paper | ' + BRIEF_LABELS.map(([, l]) => tl(l)).join(' | ') + ' |')
  out.push('|' + ' --- |'.repeat(BRIEF_LABELS.length + 1))
  for (const p of papers)
    out.push(
      `| ${cell(p.title)}${p.year ? ` (${p.year})` : ''} | ` + BRIEF_LABELS.map(([k]) => cell(p.brief[k])).join(' | ') + ' |',
    )

  // ---- Bezüge zwischen Papers (Text + Mermaid-Diagramm, z.B. in Obsidian/GitHub darstellbar) ----
  const ids = new Set(papers.map((p) => p.id))
  const links = allLinks.filter((l) => ids.has(l.from) && ids.has(l.to))
  if (links.length) {
    const byId = new Map(papers.map((p) => [p.id, p]))
    out.push('', t('## Bezüge zwischen den Papers', '## Links between the papers'), '')
    for (const type of LINK_TYPES) {
      const ls = links.filter((l) => l.type === type.key)
      if (!ls.length) continue
      out.push(`**${tl(type.label)}**`, '')
      for (const l of ls) {
        const a = byId.get(l.from)!
        const b = byId.get(l.to)!
        out.push(`- ${a.title} ${citeInline(a)} ${tl(type.label)} ${b.title} ${citeInline(b)}${l.note ? ` – ${l.note}` : ''}`)
      }
      out.push('')
    }
    const node = (id: string) => 'p' + papers.findIndex((p) => p.id === id)
    const label = (p: Paper) => citeInline(p).slice(1, -1).replace(/"/g, "'")
    out.push('```mermaid', 'graph LR')
    for (const p of papers) out.push(`  ${node(p.id)}["${label(p)}"]`)
    for (const l of links) out.push(`  ${node(l.from)} -->|${tl(LINK_TYPES.find((x) => x.key === l.type)?.label ?? '')}| ${node(l.to)}`)
    out.push('```')
  }

  for (const p of papers) {
    out.push('', '---', '', paperToMarkdown(p, annosOf(p.id)).replace(/^# /, '## ').replace(/\n## /g, '\n### '))
  }

  out.push('', '---', '', t('## Literaturverzeichnis', '## References'), '')
  for (const p of [...papers].sort((a, b) => fullReference(a).localeCompare(fullReference(b)))) out.push(`- ${fullReference(p)}`)
  return out.join('\n')
}

