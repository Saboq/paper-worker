import { citeInline, citeKey, copyText, fullReference, toBibFile } from './cite'
import { colorOf } from './colors'
import { db, normalizePaper, STATUS_LABEL, type Paper, type Project } from './db'
import { download, exportAll, exportProject, safeName, toCsv } from './export'
import { tl } from './dictionary'
import { lang, t } from './lang'
import type { MenuItem } from './Menu'
import { BRIEF_FIELDS } from './Sidebar'

/** Alle Exporte eines Projekts (bzw. der ganzen Bibliothek) als Menüeinträge. */
export function exportItems(project: Project | undefined, papers: Paper[], flash: (m: string) => void): MenuItem[] {
  const base = safeName(project?.name ?? t('bibliothek', 'library'))
  const ps = papers.map(normalizePaper).sort((a, b) => (a.year || '9999').localeCompare(b.year || '9999') || a.title.localeCompare(b.title))
  const run = async (label: string, fn: () => Promise<void> | void) => {
    try {
      await fn()
      flash(label)
    } catch (e) {
      flash(`Export fehlgeschlagen: ${e instanceof Error ? e.message : e}`)
    }
  }

  const items: { label: string; icon: string; act: () => Promise<void> | void }[] = [
    {
      label: 'Projektbericht (Markdown)',
      icon: 'book',
      act: async () => download(`${base}.md`, project ? await exportProject(project.id) : await exportAll()),
    },
    { label: 'Literaturverzeichnis (BibTeX)', icon: 'quote', act: () => download(`${base}.bib`, toBibFile(ps), 'application/x-bibtex') },
    {
      label: 'Literaturverzeichnis kopieren',
      icon: 'copy',
      act: () => copyText(ps.map(fullReference).sort((a, b) => a.localeCompare(b, lang())).join('\n\n'), 'Literaturverzeichnis kopiert'),
    },
    {
      label: 'Vergleichstabelle (CSV)',
      icon: 'table',
      act: () =>
        download(
          `${base}-${t('vergleich', 'comparison')}.csv`,
          toCsv([
            [...t('Titel|Autor:innen|Jahr|Zitat|Status|Tags', 'Title|Authors|Year|Citation|Status|Tags').split('|'), ...BRIEF_FIELDS.map(([, l]) => tl(l)), t('Zitierschlüssel', 'Citation key'), 'DOI', 'arXiv'],
            ...ps.map((p) => [p.title, p.authors, p.year, citeInline(p), tl(STATUS_LABEL[p.status]), p.tags.join(', '), ...BRIEF_FIELDS.map(([k]) => p.brief[k]), citeKey(p), p.source.doi, p.source.arxiv]),
          ]),
          'text/csv',
        ),
    },
    {
      label: 'Markierungen & Notizen (CSV)',
      icon: 'marker',
      act: async () => {
        const ids = ps.map((p) => p.id)
        const annos = ids.length ? await db.annotations.where('paperId').anyOf(ids).toArray() : []
        const byId = new Map(ps.map((p) => [p.id, p]))
        const rows = annos
          .filter((a) => a.type !== 'ink')
          .sort((a, b) => (byId.get(a.paperId)?.title ?? '').localeCompare(byId.get(b.paperId)?.title ?? '') || a.page - b.page)
          .map((a) => {
            const p = byId.get(a.paperId)!
            const kind = a.type === 'highlight' ? tl(colorOf(a.color).label) : a.type === 'note' ? t('Randnotiz', 'Margin note') : t('Ausschnitt', 'Clip')
            return [p.title, citeInline(p, a.page), a.page, kind, a.text ?? a.caption ?? '', a.comment ?? '']
          })
        download(`${base}-${t('markierungen', 'highlights')}.csv`, toCsv([t('Paper|Zitat|Seite|Kategorie|Text|Kommentar', 'Paper|Citation|Page|Category|Text|Comment').split('|'), ...rows]), 'text/csv')
      },
    },
  ]

  return items.map((it) => ({ label: it.label, icon: it.icon, act: () => run(`${it.label} – fertig`, it.act) }))
}
