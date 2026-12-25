import { randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { citeInline } from '../src/cite.ts'
import { COLORS, colorOf } from '../src/colors.ts'
import { projectMarkdown } from '../src/mdexport.ts'
import { emptyBrief, emptySource, normalizePaper, uid, type Annotation, type Brief, type Paper, type Project, type ReadingDay, type StudyCard } from '../src/model.ts'
import { nextReview } from '../src/srs.ts'
import * as backups from './backups.ts'
import { enrich, ingestUrl, lookupMetadata, processPaper } from './ingest.ts'
import * as gitsync from './gitsync.ts'
import * as latex from './latex.ts'
import { citationsOfAny as citationsOf, findOpenAccess as lookupS2, searchLiteratureAny as searchLiterature, type OAResult } from './openaccess.ts'
import { missingReferences, suggestedLinks } from './refs.ts'
import * as store from './store.ts'
import { annoVersion } from './mcp.ts'
import { VERSION_HELP, annosOf, confirmName, linksAll, mergedNote, pageRef, paper, papers, project, replaceText, requireCurrent, text, versionOf } from './mcp-lib.ts'
import { locale, t, texDirs } from '../src/lang.ts'
import { tl } from '../src/dictionary.ts'
import { allQuestions, buildQueue } from '../src/study.ts'

/**
 * Erweiterte MCP-Werkzeuge: Literatur finden & importieren, Projekte verwalten, Markierungen filtern,
 * Papers vergleichen, Leseplan, Lernkarten, LaTeX, Backups, Export – plus fertige Arbeitsabläufe (Prompts).
 */
const cardsAll = () => store.all('cards') as unknown as StudyCard[]
const scopeIds = (projectId?: string, paperId?: string) =>
  paperId ? [paper(paperId).id] : papers().filter((p) => !projectId || p.projectId === projectId).map((p) => p.id)
const oaLine = (r: OAResult, i: number) =>
  `${i + 1}. ${r.title} (${r.year || 'o. J.'}) – ${r.authors.split('; ').slice(0, 3).join(', ')}${r.authors.split('; ').length > 3 ? ' et al.' : ''}` +
  `${r.venue ? ` · ${r.venue}` : ''} · ${r.citationCount ?? '?'}× ${t('zitiert', 'cited')}${r.pdfUrl ? t(' · PDF frei verfügbar', ' · PDF freely available') : ''}` +
  `${r.doi ? ` · doi:${r.doi}` : ''}${r.arxiv ? ` · arXiv:${r.arxiv}` : ''}`
const inLibrary = (r: OAResult) => {
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  return papers().find((p) => (r.doi && p.source.doi.toLowerCase() === r.doi.toLowerCase()) || (r.arxiv && p.source.arxiv === r.arxiv) || key(p.title) === key(r.title))
}

/** Eintrag ohne PDF anlegen – die Datei kann später nachgereicht werden. */
export function paperWithoutPdf(projectId: string | null, meta: Partial<Paper>): Paper {
  const now = Date.now()
  const p: Paper = {
    id: uid(), projectId, fileName: '', addedAt: now, openedAt: now, pageCount: 0, lastPage: 1, zoom: 0, status: 'neu', tags: [],
    brief: emptyBrief(), indexed: true, detectedId: '', title: '', authors: '', year: '', source: emptySource(), ...meta,
  }
  store.put('papers', p as unknown as Record<string, unknown>)
  return p
}

/** Paper aus einem Open-Access-Treffer anlegen: mit PDF, wenn frei verfügbar, sonst nur Literaturangaben. */
async function importOA(r: OAResult, projectId: string | null) {
  const have = inLibrary(r)
  if (have) return { paper: have, how: t('war schon in der Bibliothek', 'already in the library') }
  const meta: Partial<Paper> = {
    title: r.title,
    authors: r.authors,
    year: r.year,
    citationCount: r.citationCount ?? undefined,
    citationCountAt: Date.now(),
    source: { ...emptySource(), doi: r.doi, arxiv: r.arxiv, venue: r.venue, entryType: r.arxiv && !r.venue ? 'misc' : 'article' },
  }
  if (r.pdfUrl) {
    try {
      const res = await ingestUrl(r.pdfUrl, projectId, meta)
      return { paper: res.paper, how: res.duplicate ? t('war schon in der Bibliothek', 'already in the library') : t('mit PDF importiert', 'imported with PDF') }
    } catch {
      /* PDF nicht erreichbar */
    }
  }
  const p = paperWithoutPdf(projectId, meta)
  return { paper: p, how: t('ohne PDF angelegt (nicht frei verfügbar)', 'created without PDF (not freely available)') }
}

export function registerExtraTools(s: McpServer) {
  /* ---------------- Überblick ---------------- */

  s.registerTool(
    'get_overview',
    { title: t('Überblick', 'Overview'), description: 'Overall view: projects, reading status, due study questions, papers without PDF/metadata, last backup. Good starting point for any task.', annotations: { readOnlyHint: true } },
    async () => {
      const ps = papers()
      const prs = store.all('projects') as unknown as Project[]
      const annos = store.all('annotations') as unknown as Annotation[]
      const due = buildQueue(allQuestions(ps, cardsAll()), Date.now()).length
      const files = new Set(store.listFiles().map((f) => f.id))
      const last = backups.listBackups()[0]
      return text(
        [
          `${t('Bibliothek', 'Library')}: ${ps.length} Papers (${ps.filter((p) => p.status === 'gelesen').length} ${t('durchgearbeitet', 'finished')}, ${ps.filter((p) => p.status === 'lese').length} ${t('in Arbeit', 'in progress')}, ${ps.filter((p) => p.status === 'neu').length} ${t('neu', 'new')})`,
          `${t('Markierungen & Notizen', 'Highlights & notes')}: ${annos.filter((a) => a.type !== 'ink').length} · ${t('fällige Lernfragen', 'due study questions')}: ${due}`,
          `${t('Ohne PDF', 'Without PDF')}: ${ps.filter((p) => !files.has(p.id)).length} · ${t('ohne Steckbrief', 'without brief')}: ${ps.filter((p) => !Object.values(p.brief).some((v) => v.trim())).length} · ${t('ohne Katalogdaten', 'without catalogue data')} (DOI/arXiv): ${ps.filter((p) => !p.source.doi && !p.source.arxiv).length}`,
          `${t('Letztes Backup', 'Last backup')}: ${last ? new Date(last.createdAt).toLocaleString(locale()) : t('keins', 'none')}`,
          '',
          t('Projekte:', 'Projects:'),
          ...prs.map((p) => {
            const mine = ps.filter((x) => x.projectId === p.id)
            const days = p.deadline ? Math.ceil((new Date(p.deadline).getTime() - Date.now()) / 864e5) : null
            return `- [${p.id}] ${p.name}: ${mine.length} Papers, ${mine.filter((x) => x.status === 'gelesen').length} ${t('durchgearbeitet', 'finished')}${days !== null ? t(`, Abgabe in ${days} Tagen`, `, due in ${days} days`) : ''}${latex.hasProject(p.id) ? t(', LaTeX-Projekt vorhanden', ', has a LaTeX project') : ''}`
          }),
          `- ${t('ohne Projekt', 'without project')}: ${ps.filter((p) => !p.projectId).length} Papers`,
        ].join('\n'),
      )
    },
  )

  /* ---------------- Literatur finden & importieren ---------------- */

  s.registerTool(
    'search_literature',
    {
      title: t('Literatur suchen (extern)', 'Search literature (external)'),
      description: 'Searches research papers on a topic in public catalogues (not in the library). Shows citations and whether a PDF is freely available. Import with import_paper.',
      inputSchema: { query: z.string().min(3), limit: z.number().int().min(1).max(30).default(10), yearFrom: z.number().int().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, limit, yearFrom }) => {
      const res = await searchLiterature(query, limit, yearFrom)
      if (!res.length) return text('Nichts gefunden.')
      return text(res.map((r, i) => oaLine(r, i) + (inLibrary(r) ? t(' · ✓ bereits in Bibliothek', ' · ✓ already in library') : '')).join('\n'))
    },
  )

  s.registerTool(
    'import_paper',
    {
      title: t('Paper importieren', 'Import paper'),
      description:
        'Imports a paper by DOI, arXiv ID, title or direct PDF/article URL. Downloads the PDF if freely available, extracts the text, fetches metadata and names the file. Without a free PDF only the bibliographic entry is created.',
      inputSchema: {
        doi: z.string().optional(),
        arxiv: z.string().optional(),
        title: z.string().optional(),
        url: z.string().url().optional(),
        projectId: z.string().optional(),
      },
      annotations: { openWorldHint: true },
    },
    async ({ doi, arxiv, title, url, projectId }) => {
      if (projectId) project(projectId)
      if (url) {
        try {
          const r = await ingestUrl(url, projectId ?? null)
          return text(`${r.duplicate ? t('Schon vorhanden', 'Already in the library') : t('Importiert', 'Imported')}: [${r.paper.id}] ${r.paper.title} ${citeInline(r.paper)} – ${r.paper.pageCount} ${t('Seiten', 'pages')}`)
        } catch (e) {
          if (!doi && !arxiv && !title) throw e
        }
      }
      if (!doi && !arxiv && !title) throw new Error(t('Bitte doi, arxiv, title oder url angeben.', 'Please give doi, arxiv, title or url.'))
      // arXiv: direkt von arXiv laden – Metadaten kommen über DataCite, kein Katalog-Umweg nötig
      if (arxiv) {
        const id = arxiv.replace(/^arxiv:/i, '').replace(/v\d+$/, '')
        const r = await ingestUrl(`https://arxiv.org/abs/${id}`, projectId ?? null)
        return text(`${r.duplicate ? t('Schon vorhanden', 'Already in the library') : t('Importiert', 'Imported')}: [${r.paper.id}] ${r.paper.title} ${citeInline(r.paper)} – ${r.paper.pageCount} ${t('Seiten', 'pages')}`)
      }
      const r = await lookupS2({ doi, title })
      if (!r) throw new Error(t('Bei Semantic Scholar nicht gefunden – evtl. Titel genauer angeben.', 'Not found on Semantic Scholar – try a more exact title.'))
      const res = await importOA(r, projectId ?? null)
      return text(`${res.how}: [${res.paper.id}] ${res.paper.title} ${citeInline(res.paper)}`)
    },
  )

  s.registerTool(
    'import_missing_references',
    {
      title: t('Lücken automatisch schließen', 'Close gaps automatically'),
      description: 'Imports works cited by several papers of the project but missing – with PDF if freely available.',
      inputSchema: { projectId: z.string(), minCitedBy: z.number().int().min(1).default(2), max: z.number().int().min(1).max(25).default(8) },
      annotations: { openWorldHint: true },
    },
    async ({ projectId, minCitedBy, max }) => {
      project(projectId)
      const miss = missingReferences(projectId, minCitedBy).slice(0, max)
      if (!miss.length) return text(t('Keine fehlenden, mehrfach zitierten Werke gefunden.', 'No missing works cited more than once found.'))
      const lines: string[] = []
      for (const m of miss) {
        try {
          const r = await lookupS2({ doi: m.ref.doi || undefined, arxiv: m.ref.arxiv || undefined, title: m.ref.title || undefined })
          if (!r) {
            lines.push(`- ${t('nicht gefunden', 'not found')}: ${m.ref.raw.slice(0, 120)}`)
            continue
          }
          const res = await importOA(r, projectId)
          lines.push(`- ${res.how}: ${res.paper.title} (${m.count}× ${t('zitiert', 'cited')})`)
        } catch (e) {
          lines.push(t(`- Fehler bei „${m.ref.title.slice(0, 60)}“: ${e instanceof Error ? e.message : e}`, `- Error with "${m.ref.title.slice(0, 60)}": ${e instanceof Error ? e.message : e}`))
        }
      }
      return text(lines.join('\n'))
    },
  )

  s.registerTool(
    'get_citing_papers',
    { title: t('Wer zitiert das?', 'Who cites this?'), description: 'Newer works citing a paper of the library, sorted by citations.', inputSchema: { paperId: z.string(), limit: z.number().int().min(1).max(40).default(15) }, annotations: { readOnlyHint: true, openWorldHint: true } },
    async ({ paperId, limit }) => {
      const p = paper(paperId)
      const r = await citationsOf({ doi: p.source.doi || undefined, arxiv: p.source.arxiv || undefined, title: p.title }, limit)
      if (!r.paper) return text(t('Paper bei Semantic Scholar nicht gefunden.', 'Paper not found on Semantic Scholar.'))
      return text(t(`„${p.title}“ wurde ${r.paper.citationCount ?? '?'}× zitiert. Meistzitierte zitierende Arbeiten:\n`, `"${p.title}" has been cited ${r.paper.citationCount ?? '?'} times. Most cited citing works:\n`) + r.citing.slice(0, limit).map((c, i) => oaLine(c, i) + (inLibrary(c) ? t(' · ✓ in Bibliothek', ' · ✓ in library') : '')).join('\n'))
    },
  )

  s.registerTool(
    'update_metadata',
    {
      title: t('Metadaten aktualisieren', 'Update metadata'),
      description: 'Fetches title, authors, year and venue by DOI/arXiv and renames the PDF. Without id the recognised ID of the paper is used.',
      inputSchema: { paperId: z.string(), id: z.string().optional().describe('DOI or arXiv ID') },
      annotations: { openWorldHint: true },
    },
    async ({ paperId, id }) => {
      const p = paper(paperId)
      if (id) {
        const m = await lookupMetadata(id)
        store.patch('papers', paperId, { title: m.title || p.title, authors: m.authors || p.authors, year: m.year || p.year, source: { ...p.source, ...Object.fromEntries(Object.entries(m.source).filter(([, v]) => v)) } })
      } else if (!(await enrich(paperId, true))) return text(t('Keine DOI/arXiv-ID bekannt – bitte id angeben.', 'No DOI/arXiv ID known – please give id.'))
      const n = paper(paperId)
      return text(`${t('Aktualisiert', 'Updated')}: ${n.title} ${citeInline(n)} · ${t('Datei', 'File')}: ${store.fileInfo(paperId)?.name ?? '–'}`)
    },
  )

  s.registerTool(
    'reprocess_paper',
    { title: t('Paper neu verarbeiten', 'Reprocess paper'), description: 'Extracts the PDF text again (full-text search, references) and completes metadata.', inputSchema: { paperId: z.string() } },
    async ({ paperId }) => {
      paper(paperId)
      await processPaper(paperId)
      return text(t(`Neu verarbeitet: ${paper(paperId).pageCount} Seiten.`, `Reprocessed: ${paper(paperId).pageCount} pages.`))
    },
  )

  s.registerTool(
    'delete_paper',
    { title: t('Paper löschen', 'Delete paper'), description: 'Deletes a paper with its PDF, highlights, notes, study questions and links for good. Ask the user first.', inputSchema: { paperId: z.string(), confirmTitle: z.string().describe('Exact title of the paper, as confirmation') }, annotations: { destructiveHint: true } },
    async ({ paperId, confirmTitle }) => {
      const p = paper(paperId)
      confirmName(confirmTitle, p.title)
      store.deletePaper(paperId)
      return text(t(`„${p.title}“ gelöscht.`, `"${p.title}" deleted.`))
    },
  )

  /* ---------------- Projekte ---------------- */

  s.registerTool(
    'update_project',
    { title: t('Projekt bearbeiten', 'Edit project'), description: 'Changes name, description (research question) or deadline (yyyy-mm-dd, empty = none).', inputSchema: { projectId: z.string(), name: z.string().min(1).optional(), description: z.string().optional(), deadline: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/).optional(), version: z.string().optional().describe('Only for description: ' + VERSION_HELP) } },
    async ({ projectId, name, description, deadline, version }) => {
      const pr = project(projectId)
      const d = description === undefined ? null : replaceText(pr.description ?? '', description, version)
      store.patch('projects', projectId, { ...(name && { name }), ...(d && { description: d.value }), ...(deadline !== undefined && { deadline }), updatedAt: Date.now() })
      return text(`${t('Projekt aktualisiert', 'Project updated')}.${mergedNote(!!d?.merged)} ${t('Vorher', 'Before')}: ${pr.name} · ${pr.deadline || '–'}`)
    },
  )

  s.registerTool(
    'move_papers',
    { title: t('Papers einem Projekt zuordnen', 'Assign papers to a project'), description: 'Assigns several papers to a project (projectId null = no project).', inputSchema: { paperIds: z.array(z.string()).min(1), projectId: z.string().nullable() } },
    async ({ paperIds, projectId }) => {
      if (projectId) project(projectId)
      for (const id of paperIds) store.patch('papers', paper(id).id, { projectId })
      return text(t(`${paperIds.length} Papers zugeordnet.`, `${paperIds.length} papers assigned.`))
    },
  )

  /* ---------------- Markierungen & Vergleich ---------------- */

  s.registerTool(
    'list_annotations',
    {
      title: t('Markierungen & Notizen filtern', 'Filter highlights & notes'),
      description: `Highlights, margin notes and clips of a project or paper, filtered by category (${COLORS.map((c) => `${c.key} = ${tl(c.label)}`).join(', ')}), type or keyword.`,
      inputSchema: {
        projectId: z.string().optional(),
        paperId: z.string().optional(),
        color: z.enum(COLORS.map((c) => c.key) as [string, ...string[]]).optional(),
        type: z.enum(['highlight', 'note', 'clip', 'drawing']).optional().describe('Pen drawings are only listed with type drawing'),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(300).default(80),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, paperId, color, type, query, limit }) => {
      const ids = scopeIds(projectId, paperId)
      const byId = new Map(papers().map((p) => [p.id, p]))
      const q = query?.toLowerCase()
      const list = annosOf(ids)
        .filter((a) => (type === 'drawing' ? a.type === 'ink' : a.type !== 'ink' && (!type || a.type === type)) && (!color || a.color === color))
        .filter((a) => !q || `${a.text ?? ''} ${a.comment ?? ''} ${a.caption ?? ''}`.toLowerCase().includes(q))
        .sort((a, b) => (byId.get(a.paperId)?.title ?? '').localeCompare(byId.get(b.paperId)?.title ?? '') || a.page - b.page)
        .slice(0, limit)
      if (!list.length) return text(t('Keine passenden Markierungen/Notizen.', 'No matching highlights/notes.'))
      return text(
        list
          .map((a) => {
            const p = byId.get(a.paperId)!
            const what = a.type === 'highlight' ? t(`„${a.text}“`, `“${a.text}”`) : a.type === 'clip' ? `[${t('Ausschnitt', 'Clip')}] ${a.caption ?? ''}` : a.type === 'ink' ? `[${t('Zeichnung', 'Drawing')}] ${a.caption ?? ''}` : `[${t('Randnotiz', 'Margin note')}]`
            return `- [${a.id}] ${a.type === 'ink' ? '' : `${tl(colorOf(a.color).label)} · `}${what} ${citeInline(p, a.page)}${a.comment ? `\n  ${t('Kommentar', 'Comment')}${annoVersion(a)}: ${a.comment}` : ''}`
          })
          .join('\n'),
      )
    },
  )

  s.registerTool(
    'compare_papers',
    { title: t('Papers vergleichen', 'Compare papers'), description: 'Briefs of several papers (or a whole project) side by side – basis for comparison and synthesis.', inputSchema: { paperIds: z.array(z.string()).optional(), projectId: z.string().optional() }, annotations: { readOnlyHint: true } },
    async ({ paperIds, projectId }) => {
      const ps = paperIds?.length ? paperIds.map(paper) : papers().filter((p) => p.projectId === projectId)
      if (!ps.length) throw new Error(t('paperIds oder projectId angeben.', 'Give paperIds or projectId.'))
      const keys = Object.keys(emptyBrief()) as (keyof Brief)[]
      const cell = (s: string) => s.replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ').trim() || '–'
      return text(
        `| Paper | ${keys.join(' | ')} |\n|${' --- |'.repeat(keys.length + 1)}\n` +
          ps.map((p) => `| ${cell(p.title)} ${citeInline(p)} (version ${versionOf(p.brief)}) | ${keys.map((k) => cell(p.brief[k])).join(' | ')} |`).join('\n'),
      )
    },
  )

  s.registerTool(
    'suggest_links',
    { title: t('Bezüge vorschlagen', 'Suggest links'), description: 'Pairs of papers in the project that cite each other according to their reference lists but are not linked yet. Accept with add_link.', inputSchema: { projectId: z.string() }, annotations: { readOnlyHint: true } },
    async ({ projectId }) => {
      project(projectId)
      const byId = new Map(papers().map((p) => [p.id, p]))
      const sug = suggestedLinks(projectId)
      return text(sug.length ? sug.map((x) => `- ${byId.get(x.from)?.title} [${x.from}] ${t('zitiert', 'cites')} ${byId.get(x.to)?.title} [${x.to}] → add_link type=builds`).join('\n') : t('Keine neuen Vorschläge.', 'No new suggestions.'))
    },
  )

  /* ---------------- Lesen & Lernen ---------------- */

  s.registerTool(
    'get_reading_plan',
    { title: t('Leseplan', 'Reading plan'), description: 'Open pages, daily goal until the deadline, reading time of the last 14 days and the next papers.', inputSchema: { projectId: z.string() }, annotations: { readOnlyHint: true } },
    async ({ projectId }) => {
      const pr = project(projectId)
      const ps = papers().filter((p) => p.projectId === projectId)
      const reading = store.where('reading', 'projectId', [projectId]) as unknown as ReadingDay[]
      const remainingOf = (p: Paper) => (p.status === 'gelesen' ? 0 : Math.max(0, p.pageCount - Math.max(0, p.lastPage - 1)))
      const remaining = ps.reduce((n, p) => n + remainingOf(p), 0)
      const days = pr.deadline ? Math.max(1, Math.ceil((new Date(pr.deadline + 'T23:59:59').getTime() - Date.now()) / 864e5)) : null
      const secs = reading.reduce((n, r) => n + r.seconds, 0)
      const seen = reading.reduce((n, r) => n + r.pages.length, 0)
      const spp = seen >= 5 ? secs / seen : 240
      const since = new Date(Date.now() - 14 * 864e5).toLocaleDateString('sv-SE')
      const recent = reading.filter((r) => r.date >= since).reduce((n, r) => n + r.seconds, 0)
      const next = ps.filter((p) => p.status !== 'gelesen').sort((a, b) => (a.status === 'lese' ? 0 : 1) - (b.status === 'lese' ? 0 : 1) || remainingOf(a) - remainingOf(b))
      return text(
        [
          t(`Projekt „${pr.name}“: noch ${remaining} von ${ps.reduce((n, p) => n + p.pageCount, 0)} Seiten (≈ ${Math.round((remaining * spp) / 3600)} h bei ${Math.round(spp / 60)} min/Seite).`, `Project "${pr.name}": ${remaining} of ${ps.reduce((n, p) => n + p.pageCount, 0)} pages left (≈ ${Math.round((remaining * spp) / 3600)} h at ${Math.round(spp / 60)} min/page).`),
          days !== null ? t(`Abgabe in ${days} Tagen → Tagesziel ${Math.ceil(remaining / days)} Seiten.`, `Due in ${days} days → daily goal ${Math.ceil(remaining / days)} pages.`) : t('Kein Abgabedatum gesetzt (update_project deadline=yyyy-mm-dd).', 'No deadline set (update_project deadline=yyyy-mm-dd).'),
          t(`Lesezeit der letzten 14 Tage: ${Math.round(recent / 60)} min.`, `Reading time of the last 14 days: ${Math.round(recent / 60)} min.`),
          t('Als Nächstes:', 'Next:'),
          ...next.slice(0, 6).map((p) => `- [${p.id}] ${p.title} – ${p.status === 'lese' ? t(`weiter ab ${pageRef(p.lastPage)}`, `continue from ${pageRef(p.lastPage)}`) : 'neu'}, ${remainingOf(p)} ${t('Seiten offen', 'pages left')}`),
        ].join('\n'),
      )
    },
  )

  s.registerTool(
    'get_flashcards',
    {
      title: t('Lernfragen abrufen', 'Get study questions'),
      description:
        'Study questions exactly as shown under "Study today": the brief questions of each paper plus your own questions. By default only due ones, mixed across papers. Quiz the user and save each result with record_flashcard_review.',
      inputSchema: { projectId: z.string().optional(), paperId: z.string().optional(), dueOnly: z.boolean().default(true), limit: z.number().int().min(1).max(100).default(10) },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, paperId, dueOnly, limit }) => {
      const ids = new Set(scopeIds(projectId, paperId))
      const all = allQuestions(papers().filter((p) => ids.has(p.id)), cardsAll())
      const list = (dueOnly ? buildQueue(all, Date.now()) : all).slice(0, limit)
      if (!list.length) return text(dueOnly ? t('Keine fälligen Lernfragen – alles wiederholt.', 'No study questions due – all reviewed.') : t('Noch keine Lernfragen.', 'No study questions yet.'))
      return text(
        list
          .map((q) => `- [${q.id}] ${t('Fach', 'Box')} ${q.box}${q.due > Date.now() ? `, ${t('fällig', 'due')} ${new Date(q.due).toLocaleDateString(locale())}` : ''} · ${q.paper.title}\n  ${t('Frage', 'Question')}: ${q.id.includes(':brief:') ? tl(q.question) : q.question}\n  ${t('Antwort', 'Answer')}: ${q.answer || '–'}`)
          .join('\n'),
      )
    },
  )

  s.registerTool(
    'record_flashcard_review',
    { title: t('Lernfrage bewerten', 'Rate study question'), description: 'Saves whether the user knew the answer; this decides when the question is due again (spaced repetition).', inputSchema: { cardId: z.string().describe('ID from get_flashcards'), knew: z.boolean() } },
    async ({ cardId, knew }) => {
      const q = allQuestions(papers(), cardsAll()).find((x) => x.id === cardId)
      if (!q) throw new Error(t('Lernfrage nicht gefunden.', 'Study question not found.'))
      const r = nextReview(q.box, knew, Date.now())
      store.put('cards', { ...q.state, ...r } as unknown as Record<string, unknown>)
      return text(t(`Gespeichert: Fach ${r.box}, wieder fällig am ${new Date(r.due).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })}.`, `Saved: box ${r.box}, due again ${new Date(r.due).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })}.`))
    },
  )

  /* ---------------- LaTeX ---------------- */

  s.registerTool(
    'latex_search',
    { title: t('Im LaTeX-Projekt suchen', 'Search the LaTeX project'), description: 'Searches all .tex files for a term (with file and line).', inputSchema: { projectId: z.string(), query: z.string().min(2) }, annotations: { readOnlyHint: true } },
    async ({ projectId, query }) => {
      const q = query.toLowerCase()
      const hits: string[] = []
      for (const f of latex.listFiles(projectId).filter((x) => x.path.endsWith('.tex'))) {
        latex.readProjectFile(projectId, f.path).toString('utf8').split('\n').forEach((l, i) => l.toLowerCase().includes(q) && hits.push(`${f.path}:${i + 1}: ${l.trim().slice(0, 160)}`))
      }
      return text(hits.slice(0, 80).join('\n') || t('Keine Treffer.', 'No matches.'))
    },
  )

  s.registerTool(
    'latex_delete_file',
    { title: t('LaTeX-Datei löschen', 'Delete LaTeX file'), description: 'Deletes a file in the LaTeX project (main.tex is protected).', inputSchema: { projectId: z.string(), path: z.string() }, annotations: { destructiveHint: true } },
    async ({ projectId, path }) => {
      if (path === 'main.tex') throw new Error(t('main.tex kann nicht gelöscht werden.', 'main.tex cannot be deleted.'))
      latex.deleteProjectFile(projectId, path)
      return text(t(`${path} gelöscht. Ggf. \\input in main.tex entfernen.`, `${path} deleted. Remove its \\input from main.tex if necessary.`))
    },
  )

  /* ---------------- Export & Backups ---------------- */

  s.registerTool(
    'export_project_report',
    { title: t('Projektbericht', 'Project report'), description: 'Complete project report as Markdown: notebook, comparison table, links (with Mermaid diagram), briefs, highlights, references.', inputSchema: { projectId: z.string() }, annotations: { readOnlyHint: true } },
    async ({ projectId }) => {
      const pr = project(projectId)
      const ps = papers().filter((p) => p.projectId === projectId)
      const annos = annosOf(ps.map((p) => p.id))
      return text(projectMarkdown(pr, ps, (id) => annos.filter((a) => a.paperId === id), linksAll()))
    },
  )

  s.registerTool(
    'sync_project_repo',
    {
      title: t('Projekt mit Git abgleichen', 'Sync project with Git'),
      description:
        'Syncs a project with its connected Git repository (GitHub, GitLab …): fetches changed LaTeX files, then writes LaTeX, bibliography, notebook and one Markdown file per paper and pushes. Private notes are never transferred. Connect first with connect_project_repo.',
      inputSchema: { projectId: z.string() },
    },
    async ({ projectId }) => {
      const r = await gitsync.sync(projectId)
      return text(`${r.message}${r.commit ? ` (Commit ${r.commit})` : ''}`)
    },
  )

  s.registerTool(
    'create_backup',
    { title: t('Backup erstellen', 'Create backup'), description: 'Backs up all data now (database, PDFs, LaTeX). Recommended before larger changes.' },
    async () => {
      const b = backups.createBackup('manuell')
      return text(`${t('Backup erstellt', 'Backup created')}: ${b.name} (${b.papers} Papers, ${(b.bytes / 1048576).toFixed(1)} MB).`)
    },
  )

  s.registerTool(
    'list_backups',
    { title: t('Backups auflisten', 'List backups'), description: 'Existing backups; use restore_backup or delete_backup with their name.', annotations: { readOnlyHint: true } },
    async () => text(backups.listBackups().map((b) => `- ${b.name} · ${tl(b.reason)} · ${b.papers} Papers · ${b.annotations} ${t('Notizen', 'notes')}`).join('\n') || t('Keine Backups.', 'No backups.')),
  )

  /* ---------------- Lernkarten (Selbsttest) ---------------- */

  s.registerTool(
    'add_flashcards',
    {
      title: t('Lernfragen anlegen', 'Add study questions'),
      description:
        'Adds comprehension questions to a paper (shown under “Study today”). Good questions ask for explaining, comparing or justifying rather than recalling numbers.',
      inputSchema: { paperId: z.string(), cards: z.array(z.object({ question: z.string().min(5), answer: z.string().min(2) })).min(1).max(20) },
    },
    async ({ paperId, cards }) => {
      paper(paperId)
      const made = cards.map((c) => ({ id: randomUUID(), paperId, question: c.question, answer: c.answer, box: 0, due: 0 }))
      store.bulkPut('cards', made)
      return text(`${cards.length} ${t('Lernfragen angelegt', 'study questions added')}:\n${made.map((c) => `- [${c.id}] ${c.question}`).join('\n')}`)
    },
  )

  s.registerTool(
    'update_flashcard',
    { title: t('Lernfrage ändern', 'Edit study question'), description: 'Changes question or answer of an own study question. Brief questions are changed with update_brief.', inputSchema: { cardId: z.string(), question: z.string().min(5).optional(), answer: z.string().min(2).optional() } },
    async ({ cardId, question, answer }) => {
      const c = store.get('cards', cardId) as unknown as StudyCard | undefined
      if (!c?.question) throw new Error(t('Lernfrage nicht gefunden.', 'Study question not found.'))
      store.patch('cards', cardId, { ...(question && { question }), ...(answer && { answer }) })
      return text(`${t('Lernfrage aktualisiert. Vorher', 'Study question updated. Before')}: ${c.question} – ${c.answer ?? ''}`)
    },
  )

  s.registerTool(
    'delete_flashcard',
    { title: t('Lernfrage löschen', 'Delete study question'), description: 'Deletes an own study question.', inputSchema: { cardId: z.string() }, annotations: { destructiveHint: true } },
    async ({ cardId }) => {
      const c = store.get('cards', cardId) as unknown as StudyCard | undefined
      if (!c?.question) throw new Error(t('Lernfrage nicht gefunden.', 'Study question not found.'))
      store.del('cards', cardId)
      return text(`${t('Lernfrage gelöscht', 'Study question deleted')}: ${c.question}`)
    },
  )

  /* ---------------- Arbeitsabläufe (Prompts) ---------------- */

  const prompt = (name: string, title: string, description: string, args: Record<string, z.ZodString | z.ZodOptional<z.ZodString>>, build: (a: Record<string, string | undefined>) => string) =>
    s.registerPrompt(name, { title, description, argsSchema: args }, (a) => ({
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: build(a as Record<string, string | undefined>) } }],
    }))

  prompt(
    'work_through_paper',
    t('Paper durcharbeiten', 'Work through a paper'),
    t('Ein Paper gründlich lesen, Steckbrief füllen, Kernstellen markieren und Fragen notieren.', 'Read a paper thoroughly, fill in the brief, highlight key passages and note questions.'),
    { paperId: z.string() },
    ({ paperId }) => t(`Arbeite das Paper ${paperId} in Paper Worker gründlich durch:
1. get_paper und read_paper_text (seitenweise) lesen.
2. update_brief: die 4 W-Fragen (question = Ziel, why = Stand der Forschung, method = Vorgehen, findings = Ergebnisse) ausführlich, auf Deutsch, mit Seitenangaben.
2b. create_graphic (paperId, kind stages): das Vorgehen als Stufen (Daten → Vorgehen → Evaluation → Ergebnis). Wichtige Abbildungen mit get_page_image ansehen und mit add_clip ausschneiden.
3. 6–12 Markierungen mit add_highlights mit passenden Kategorien (yellow Kernaussage, green Definition, blue Methode, orange Ergebnis, pink Kritik/Frage), jeweils mit kurzem Kommentar.
4. 2–4 add_note mit offenen Fragen oder Verbindungen zu anderen Papers (find_similar_papers) und ggf. add_link.
5. add_flashcards: 3–5 Verständnisfragen (Warum/Wie/Vergleich) mit kurzer Musterantwort.
6. update_paper status=gelesen. Fasse am Ende in 5 Sätzen zusammen, was du angelegt hast.`, `Work through paper ${paperId} in Paper Worker thoroughly:
1. Read get_paper and read_paper_text (page by page).
2. update_brief: answer the four questions (question = goal, why = state of research, method = approach, findings = results) in detail, in English, with page numbers.
3. create_graphic (paperId, kind stages): the method as stages (data → approach → evaluation → result). Look at key figures with get_page_image and cut them out with add_clip.
4. 6–12 passages with add_highlights in fitting categories (yellow key claim, green definition, blue method, orange result, pink critique/question), each with a short comment.
5. 2–4 add_note with open questions or connections to other papers (find_similar_papers), and add_link where useful.
6. add_flashcards: 3–5 comprehension questions (why/how/compare) with short model answers.
7. update_paper status=gelesen (finished). End with a five-sentence summary of what you added.`),
  )

  prompt(
    'write_survey_chapter',
    t('Survey-Kapitel in LaTeX schreiben', 'Write a survey chapter in LaTeX'),
    t('Ein Kapitel aus Steckbriefen und Markierungen schreiben, zitieren und kompilieren.', 'Write, cite and compile a chapter from briefs and highlights.'),
    { projectId: z.string(), chapter: z.string().describe('Topic/title of the chapter') },
    ({ projectId, chapter }) => t(`Schreibe im Projekt ${projectId} das Survey-Kapitel „${chapter}“ in LaTeX:
1. get_project, compare_papers und list_annotations (Kategorien Kernaussage, Ergebnis, Kritik) lesen; bei Bedarf search_fulltext.
2. Gliedere das Kapitel (Unterabschnitte), vergleiche Ansätze statt Papers einzeln nacheinander zu beschreiben.
3. Zitiere jede Aussage mit \\citep[S.~x]{schluessel} (Schlüssel aus get_citation) und wörtliche Zitate mit \\enquote{…}.
4. latex_write_file nach ${texDirs().chapters}/<nummer>-<kurzname>.tex mit addToMain=true, dann latex_compile und Fehler beheben, bis es fehlerfrei ist.
5. Berichte, welche Papers du genutzt hast und wo Belege noch fehlen.`, `Write the survey chapter "${chapter}" in LaTeX for project ${projectId}:
1. Read get_project, compare_papers and list_annotations (key claims, results, critique); use search_fulltext if needed.
2. Structure the chapter (subsections) and compare approaches instead of describing one paper after another.
3. Support every statement with \\citep[p.~x]{key} (keys from get_citation) and use \\enquote{…} for verbatim quotes.
4. latex_write_file to the chapter folder (see latex_list_files) with addToMain=true, then latex_compile and fix errors until it is clean.
5. Report which papers you used and where evidence is still missing.`),
  )

  prompt(
    'close_literature_gaps',
    t('Literaturlücken schließen', 'Close literature gaps'),
    t('Fehlende Grundlagenarbeiten finden, importieren und Bezüge anlegen.', 'Find missing foundational works, import them and add links.'),
    { projectId: z.string() },
    ({ projectId }) => t(`Prüfe das Projekt ${projectId} auf Lücken:
1. find_missing_references und suggest_links ansehen.
2. Mit der Nutzer:in abstimmen, welche fehlenden Werke relevant sind, dann import_missing_references bzw. import_paper.
3. Vorgeschlagene Bezüge mit add_link (type builds/related) übernehmen, mit kurzer Begründung.
4. Optional search_literature für neuere Arbeiten seit dem jüngsten Paper (yearFrom) und get_citing_papers für die zentralen Papers.
5. Zusammenfassung: was importiert wurde, was noch fehlt.`, `Check project ${projectId} for gaps:
1. Look at find_missing_references and suggest_links.
2. Agree with the user which missing works are relevant, then import_missing_references or import_paper.
3. Accept suggested links with add_link (type builds/related) and a short reason.
4. Optionally search_literature for work newer than the latest paper (yearFrom) and get_citing_papers for the central papers.
5. Summary: what was imported, what is still missing.`),
  )

  prompt(
    'quiz_me',
    t('Mit Lernfragen abfragen', 'Quiz me'),
    t('Die Nutzer:in mit fälligen Lernfragen abfragen und Ergebnisse speichern.', 'Quiz the user with due study questions and save the results.'),
    { projectId: z.string().optional() },
    ({ projectId }) => t(`Frage mich mit meinen fälligen Lernfragen ab${projectId ? ` (${t('Projekt', 'project')} ${projectId})` : ''}:
1. get_flashcards (dueOnly=true, limit 10).
2. Stelle jeweils nur die Frage, warte auf meine Antwort, vergleiche sie dann mit der Antwort und erkläre kurz.
3. record_flashcard_review mit knew=true/false.
4. Am Ende: Bilanz und welche Themen ich wiederholen sollte.`, `Quiz me with my due study questions${projectId ? ` (${t('Projekt', 'project')} ${projectId})` : ''}:
1. get_flashcards (dueOnly=true, limit 10).
2. Ask only one question at a time, wait for my answer, then compare it with the stored answer and explain briefly.
3. record_flashcard_review with knew=true/false.
4. At the end: a summary and which topics I should review.`),
  )

  prompt(
    'project_status',
    t('Projektstatus & nächste Schritte', 'Project status & next steps'),
    t('Stand des Surveys, Leseplan und konkrete nächste Schritte.', 'State of the survey, reading plan and concrete next steps.'),
    { projectId: z.string() },
    ({ projectId }) => t(`Gib mir einen Statusbericht für Projekt ${projectId}: get_overview, get_reading_plan, compare_papers (welche Steckbriefe fehlen?), find_missing_references und latex_list_files. Schließe mit einer priorisierten Liste der nächsten 5 Schritte bis zur Abgabe.`, `Give me a status report for project ${projectId}: get_overview, get_reading_plan, compare_papers (which briefs are missing?), find_missing_references and latex_list_files. End with a prioritised list of the next 5 steps until the deadline.`),
  )
}
