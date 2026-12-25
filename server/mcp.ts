import type { IncomingMessage, ServerResponse } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { citeInline, citeKey, fullReference, toBibFile, toBibtex } from '../src/cite.ts'
import { COLORS, colorOf } from '../src/colors.ts'
import {
  BRIEF_SCHEMA,
  LINK_TYPES,
  emptyBrief,
  linkType,
  uid,
  type Annotation,
  type Brief,
  type Paper,
  type PaperLink,
  type PageText,
  type Project,
} from '../src/model.ts'
import * as latex from './latex.ts'
import { missingReferences, referencesFor } from './refs.ts'
import { search as fulltextSearch, similarPapers } from './search.ts'
import * as store from './store.ts'
import { registerExtraTools } from './mcp-extra.ts'
import { registerGraphicTools } from './mcp-graphics.ts'
import { registerManageTools } from './mcp-manage.ts'
import { pageJob } from './pageview.ts'
import { VERSION_HELP, annosOf, linksAll, mergedNote, pageRef, paper, papers, project, replaceFields, replaceText, text, versionOf } from './mcp-lib.ts'
import { lang, t, texDirs } from '../src/lang.ts'
import { tl } from '../src/dictionary.ts'

/**
 * MCP-Server: gibt Claude / ChatGPT vollen Zugriff auf die Bibliothek – lesen, suchen, zitieren
 * und auch schreiben (Markierungen, Notizen, Steckbriefe, Bezüge, Notizbuch, Entwurf).
 * Alle Änderungen erscheinen sofort live in der Weboberfläche.
 */

const textsOf = (pid: string) =>
  (store.where('texts', 'paperId', [pid]) as unknown as PageText[]).sort((a, b) => a.page - b.page)

const norm = (s: string) => s.toLowerCase().replace(/[-­]\s+/g, '').replace(/\s+/g, ' ').trim()
const colorKeys = COLORS.map((c) => c.key) as [string, ...string[]]
const colorHelp = () => COLORS.map((c) => `${c.key} = ${tl(c.label)}`).join(', ')

const paperLine = (p: Paper) =>
  `- [${p.id}] ${p.title} ${citeInline(p)} · Status: ${p.status}${p.tags.length ? ' · #' + p.tags.join(' #') : ''}`

/** Kommentar und Beschriftung gehören zusammen: eine Version für beides. */
export const annoBody = (a: Annotation) => ({ comment: a.comment ?? '', caption: a.caption ?? '' })
export const annoVersion = (a: Annotation) => (a.comment || a.caption ? ` (version ${versionOf(annoBody(a))})` : '')

function describeAnno(a: Annotation, p: Paper) {
  const c = tl(colorOf(a.color).label)
  if (a.type === 'highlight') return `  - [${a.id}] ${pageRef(a.page)} · ${c}: „${a.text}“ ${citeInline(p, a.page)}${a.comment ? `\n    ${t('Kommentar', 'Comment')}${annoVersion(a)}: ${a.comment}` : ''}`
  if (a.type === 'note') return `  - [${a.id}] ${pageRef(a.page)} · ${t('Randnotiz', 'Margin note')}${annoVersion(a)}: ${a.comment}`
  if (a.type === 'clip') return `  - [${a.id}] ${pageRef(a.page)} · ${t('Ausschnitt', 'Clip')}: ${a.caption || t('(ohne Beschriftung)', '(no caption)')}${annoVersion(a)}${a.comment ? ` – ${a.comment}` : ''}`
  return ''
}

function touch(id: string, patch: Partial<Paper>) {
  store.patch('papers', id, patch as Record<string, unknown>)
}

/** base = Adresse, unter der der Agent den Server erreicht (für Links zu PDFs und zum Hochladen). */
export function buildMcpServer(base = 'http://localhost:5199') {
  const s = new McpServer(
    { name: 'paper-worker', version: '1.0.0' },
    {
      instructions:
        'Paper Worker is the user\'s reading and note-taking app for research papers. ' +
        'Start with get_overview, then list_projects / list_papers; read get_paper (brief, highlights, notes) and read_paper_text. ' +
        'New literature: search_literature → import_paper; PDFs from this computer: upload_paper; gaps: find_missing_references → import_missing_references. ' +
        'Ready-made workflows are available as prompts (work_through_paper, write_survey_chapter, close_literature_gaps, quiz_me, project_status). ' +
        'Run create_backup before larger changes and ask the user before deleting anything. Reading status: neu = new, lese = reading, gelesen = finished. ' +
        'Always cite with page numbers in the format returned by get_citation. ' +
        'You may change everything in the library; reads return a version for longer texts – pass it when you replace them, so nothing the user wrote meanwhile is lost. ' +
        'To see figures, tables or the layout use get_page_image; mark pages up with add_highlights, add_drawing, add_note and add_clip; draw anything else with create_graphic (flow charts, trees, timelines, charts, tables, free SVG). ' +
        'Changes appear in the app immediately. Highlights must occur verbatim in the PDF text.',
    },
  )

  /* ---------------- Lesen ---------------- */

  s.registerTool(
    'list_projects',
    { title: t('Projekte auflisten', 'List projects'), description: 'All projects with number of papers and deadline.', annotations: { readOnlyHint: true } },
    async () => {
      const ps = store.all('projects') as unknown as Project[]
      const all = papers()
      if (!ps.length) return text(t('Noch keine Projekte.', 'No projects yet.'))
      return text(
        ps
          .map((p) => {
            const mine = all.filter((x) => x.projectId === p.id)
            return `- [${p.id}] ${p.name} · ${mine.length} Papers (${mine.filter((x) => x.status === 'gelesen').length} ${t('durchgearbeitet', 'finished')})${p.deadline ? ` · ${t('Abgabe', 'due')} ${p.deadline}` : ''}${p.description ? `\n  ${p.description}` : ''}`
          })
          .join('\n'),
      )
    },
  )

  s.registerTool(
    'list_papers',
    {
      title: t('Papers auflisten', 'List papers'),
      description: 'Papers in the library, optionally filtered by project, reading status (neu = new, lese = reading, gelesen = finished) or a term in title/authors/tags.',
      inputSchema: {
        projectId: z.string().optional().describe('Only papers of this project'),
        status: z.enum(['neu', 'lese', 'gelesen']).optional(),
        query: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, status, query }) => {
      const ql = query?.toLowerCase()
      const list = papers()
        .filter((p) => !projectId || p.projectId === projectId)
        .filter((p) => !status || p.status === status)
        .filter((p) => !ql || `${p.title} ${p.authors} ${p.tags.join(' ')}`.toLowerCase().includes(ql))
        .sort((a, b) => (a.year || '9999').localeCompare(b.year || '9999'))
      return text(list.length ? list.map(paperLine).join('\n') : t('Keine Papers gefunden.', 'No papers found.'))
    },
  )

  s.registerTool(
    'get_paper',
    {
      title: t('Paper im Detail', 'Paper details'),
      description: 'Metadata, reference, brief, tags and all highlights, margin notes, clips and links of a paper, plus the link to its PDF.',
      inputSchema: { paperId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ paperId }) => {
      const p = paper(paperId)
      const annos = annosOf([paperId])
        .filter((a) => a.type !== 'ink')
        .sort((a, b) => a.page - b.page)
      const byId = new Map(papers().map((x) => [x.id, x]))
      const links = linksAll().filter((l) => l.from === paperId || l.to === paperId)
      const brief = (Object.keys(emptyBrief()) as (keyof Brief)[])
        .map((k) => `  ${k}: ${p.brief[k] || '–'}`)
        .join('\n')
      return text(
        [
          `# ${p.title}`,
          `ID: ${p.id} · ${citeInline(p)} · ${t('Zitierschlüssel', 'Citation key')}: ${citeKey(p)}`,
          `${t('Literaturangabe', 'Reference')}: ${fullReference(p)}`,
          `PDF: ${store.fileInfo(p.id) ? `${base}/api/files/${p.id}` : t('keins – mit upload_paper (paperId) nachreichen', 'none – add one with upload_paper (paperId)')}`,
          `Status: ${p.status} · ${t('Seiten', 'Pages')}: ${p.pageCount} · ${t('zuletzt gelesen', 'last read')} ${pageRef(p.lastPage)} · Tags: ${p.tags.join(', ') || '–'}`,
          `${t('Steckbrief', 'Brief')} (version ${versionOf(p.brief)}):\n${brief}`,
          `${t('Markierungen & Notizen', 'Highlights & notes')} (${annos.length}):\n${annos.map((a) => describeAnno(a, p)).join('\n') || '  –'}`,
          `${t('Bezüge', 'Links')}:\n${links
              .map((l) =>
                l.from === paperId
                  ? `  - [${l.id}] ${t('dieses Paper', 'this paper')} ${tl(linkType(l.type).label)} ${byId.get(l.to)?.title ?? '?'}${l.note ? ` – ${l.note}` : ''}`
                  : `  - [${l.id}] ${byId.get(l.from)?.title ?? '?'} ${tl(linkType(l.type).label)} ${t('diesem Paper', 'this paper')}${l.note ? ` – ${l.note}` : ''}`,
              )
              .join('\n') || '  –'}`,
        ].join('\n\n'),
      )
    },
  )

  s.registerTool(
    'read_paper_text',
    {
      title: t('Volltext lesen', 'Read full text'),
      description: 'Extracted text of a paper, page by page. Give a page range for long papers.',
      inputSchema: {
        paperId: z.string(),
        fromPage: z.number().int().min(1).optional(),
        toPage: z.number().int().min(1).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ paperId, fromPage, toPage }) => {
      const p = paper(paperId)
      const pages = textsOf(paperId).filter((x) => (!fromPage || x.page >= fromPage) && (!toPage || x.page <= toPage))
      if (!pages.length) return text(t(`Für „${p.title}“ ist noch kein Text indexiert (Paper einmal in der App öffnen).`, `No text indexed for "${p.title}" yet. If it has a PDF, run reprocess_paper.`))
      let out = ''
      for (const pg of pages) {
        const chunk = `\n\n--- ${t('Seite', 'Page')} ${pg.page} ---\n${pg.text}`
        if (out.length + chunk.length > 80_000) {
          out += `\n\n[${t('gekürzt – weiter mit', 'truncated – continue with')} fromPage=${pg.page}]`
          break
        }
        out += chunk
      }
      return text(`# ${p.title} ${citeInline(p)}${out}`)
    },
  )

  s.registerTool(
    'search_fulltext',
    {
      title: t('Volltextsuche', 'Full-text search'),
      description: 'Searches the text of all PDFs (optionally one project) by relevance; handles word forms and typos. Operators: "phrase", -exclude, OR, prefix*.',
      inputSchema: { query: z.string().min(2), projectId: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ query, projectId }) => {
      const ids = papers().filter((p) => !projectId || p.projectId === projectId).map((p) => p.id)
      const r = fulltextSearch(query, ids)
      const byId = new Map(papers().map((p) => [p.id, p]))
      if (!r.results.length && !r.notes.length) return text(t(`Keine Treffer für „${query}“.`, `No matches for "${query}".`))
      const out = r.results.slice(0, 15).map((h) => {
        const p = byId.get(h.paperId)!
        const pages = h.pages.slice(0, 4).map((pg) => `  ${pageRef(pg.page)}: ${pg.snippets[0].map((x) => (x.hit ? `**${x.t}**` : x.t)).join('')}`)
        return `[${p.id}] ${p.title} ${citeInline(p)} – ${h.hits} ${t('Treffer', 'matches')}\n${pages.join('\n')}`
      })
      const notes = r.notes.slice(0, 10).map((n) => `- [${n.annotationId}] ${byId.get(n.paperId)?.title} ${pageRef(n.page)}: ${n.text} ${n.comment ? `(${t('Notiz', 'note')}: ${n.comment})` : ''}`)
      return text([Object.keys(r.corrections).length ? `${t('Tippfehler berücksichtigt', 'Typos corrected')}: ${JSON.stringify(r.corrections)}` : '', ...out, notes.length ? `\n${t('In den Notizen', 'In the notes')}:\n${notes.join('\n')}` : ''].filter(Boolean).join('\n\n'))
    },
  )

  s.registerTool(
    'get_project',
    {
      title: t('Projektübersicht', 'Project overview'),
      description: 'Project with description, notebook, comparison matrix (briefs of all papers) and links – ideal for synthesis.',
      inputSchema: { projectId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => {
      const pr = project(projectId)
      const ps = papers().filter((p) => p.projectId === projectId)
      const ids = new Set(ps.map((p) => p.id))
      const byId = new Map(ps.map((p) => [p.id, p]))
      const links = linksAll().filter((l) => ids.has(l.from) && ids.has(l.to))
      return text(
        [
          `# ${pr.name}${pr.deadline ? ` (${t('Abgabe', 'due')} ${pr.deadline})` : ''}`,
          pr.description && `${t('Beschreibung', 'Description')} (version ${versionOf(pr.description)}): ${pr.description}`,
          `## ${t('Notizbuch', 'Notebook')} (version ${versionOf(pr.notebook)})\n${pr.notebook || '–'}`,
          `## ${t('Papers & Steckbriefe', 'Papers & briefs')}\n${ps
            .map(
              (p) =>
                `### [${p.id}] ${p.title} ${citeInline(p)} (version ${versionOf(p.brief)})\n` +
                (Object.keys(emptyBrief()) as (keyof Brief)[]).map((k) => `- ${k}: ${p.brief[k] || '–'}`).join('\n'),
            )
            .join('\n\n')}`,
          `## ${t('Bezüge', 'Links')}\n${links.map((l) => `- [${l.id}] ${byId.get(l.from)?.title} ${tl(linkType(l.type).label)} ${byId.get(l.to)?.title}${l.note ? ` – ${l.note}` : ''}`).join('\n') || '–'}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      )
    },
  )

  s.registerTool(
    'get_citation',
    {
      title: t('Zitat / Literaturangabe', 'Citation / reference'),
      description: 'Short citation (optionally with page), full reference and BibTeX of a paper.',
      inputSchema: { paperId: z.string(), page: z.number().int().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ paperId, page }) => {
      const p = paper(paperId)
      return text(`${t('Kurzzitat', 'Citation')}: ${citeInline(p, page)}\n${t('Literaturangabe', 'Reference')}: ${fullReference(p)}\n\n${toBibtex(p)}`)
    },
  )

  s.registerTool(
    'get_bibtex',
    {
      title: t('BibTeX exportieren', 'Export BibTeX'),
      description: 'BibTeX for all papers of a project or for a list of paper IDs.',
      inputSchema: { projectId: z.string().optional(), paperIds: z.array(z.string()).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, paperIds }) => {
      const ps = papers().filter((p) => (paperIds ? paperIds.includes(p.id) : !projectId || p.projectId === projectId))
      return text(toBibFile(ps) || t('Keine Papers.', 'No papers.'))
    },
  )

  s.registerTool(
    'find_missing_references',
    {
      title: t('Lücken im Literaturverzeichnis', 'Gaps in the references'),
      description: 'Works cited by several papers of a project but missing from the library.',
      inputSchema: { projectId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => {
      project(projectId)
      const miss = missingReferences(projectId)
      if (!miss.length) return text(t('Keine häufig zitierten fehlenden Werke gefunden (oder Literaturverzeichnisse noch nicht analysiert).', 'No frequently cited missing works found (or reference lists not analysed yet).'))
      return text(miss.slice(0, 40).map((m) => `- ${m.count}× ${t('zitiert', 'cited')}: ${m.ref.raw}${m.ref.doi ? ` (doi:${m.ref.doi})` : m.ref.arxiv ? ` (arXiv:${m.ref.arxiv})` : ''}`).join('\n'))
    },
  )

  s.registerTool(
    'get_references',
    {
      title: t('Literaturverzeichnis eines Papers', 'References of a paper'),
      description: 'Extracted reference list of a paper; marks which works are already in the library.',
      inputSchema: { paperId: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ paperId }) => {
      const p = paper(paperId)
      const refs = referencesFor(paperId)
      if (!refs.length) return text(t(`Kein Literaturverzeichnis in „${p.title}“ erkannt.`, `No reference list recognised in "${p.title}".`))
      return text(refs.map((r, i) => `${i + 1}. ${r.matchedPaperId ? t('✓ [in Bibliothek] ', '✓ [in library] ') : ''}${r.raw}`).join('\n'))
    },
  )

  /* ---------------- Schreiben ---------------- */

  s.registerTool(
    'add_highlights',
    {
      title: t('Textstellen markieren', 'Highlight passages'),
      description: `Highlights one or many verbatim passages in the PDF (each with an optional comment). Colours: ${colorHelp()}. Without page the whole paper is searched. Passages that are not found are reported, the others are saved.`,
      inputSchema: {
        paperId: z.string(),
        highlights: z
          .array(
            z.object({
              text: z.string().min(3).describe('Verbatim from the PDF text (read_paper_text), a few sentences at most'),
              page: z.number().int().min(1).optional(),
              color: z.enum(colorKeys).default('yellow'),
              comment: z.string().optional(),
            }),
          )
          .min(1)
          .max(60),
      },
    },
    async ({ paperId, highlights }) => {
      const p = paper(paperId)
      const pages = textsOf(paperId).map((x) => ({ page: x.page, text: norm(x.text) }))
      const found = highlights.map((h) => ({ h, page: pages.find((x) => (!h.page || x.page === h.page) && x.text.includes(norm(h.text)))?.page }))
      const missing = found.filter((x) => !x.page).map((x) => `- "${x.h.text.slice(0, 120)}"${x.h.page ? ` (${pageRef(x.h.page)})` : ''}`)
      const hint = t('Nutze read_paper_text und übernimm die Stelle wörtlich (kürzer ist sicherer).', 'Use read_paper_text and copy the passage verbatim (shorter is safer).')
      if (missing.length === highlights.length) throw new Error(`${t('Text nicht gefunden', 'Text not found')}:\n${missing.join('\n')}\n${hint}`)

      const now = Date.now()
      const annos: Annotation[] = []
      for (const page of new Set(found.flatMap((x) => x.page ?? []))) {
        const here = found.filter((x) => x.page === page)
        // Lage gleich bestimmen; gelingt das nicht, sucht die App sie beim Anzeigen
        const rects = await pageJob(paperId, { page, find: here.map((x) => x.h.text) }).then((r) => r.found, () => [])
        here.forEach(({ h }, i) =>
          annos.push({ id: uid(), paperId, page, type: 'highlight', color: h.color, createdAt: now, updatedAt: now, rects: rects[i] ?? [], text: h.text.replace(/\s+/g, ' ').trim(), comment: h.comment ?? '', pendingAnchor: !rects[i]?.length }),
        )
      }
      store.bulkPut('annotations', annos as unknown as Record<string, unknown>[])
      const list = annos.map((a) => `- ${pageRef(a.page)} (${tl(colorOf(a.color).label)}) [${a.id}] ${citeInline(p, a.page)}: ${a.text!.slice(0, 80)}`).join('\n')
      return text(`${t('Markiert', 'Highlighted')}:\n${list}${missing.length ? `\n\n${t('Nicht gefunden', 'Not found')}:\n${missing.join('\n')}\n${hint}` : ''}`)
    },
  )

  s.registerTool(
    'add_note',
    {
      title: t('Randnotiz hinzufügen', 'Add margin note'),
      description: `Writes a margin note on a page. Colours: ${colorHelp()}.`,
      inputSchema: {
        paperId: z.string(),
        page: z.number().int().min(1),
        text: z.string().min(1),
        position: z.number().min(0).max(1).optional().describe('Vertical position on the page (0 = top, 1 = bottom)'),
        color: z.enum(colorKeys).default('pink'),
      },
    },
    async ({ paperId, page, text: body, position, color }) => {
      const p = paper(paperId)
      if (p.pageCount && page > p.pageCount) throw new Error(t(`Das Paper hat nur ${p.pageCount} Seiten.`, `The paper only has ${p.pageCount} pages.`))
      const existing = annosOf([paperId]).filter((a) => a.type === 'note' && a.page === page).length
      const now = Date.now()
      const a: Annotation = {
        id: uid(),
        paperId,
        page,
        type: 'note',
        color,
        createdAt: now,
        updatedAt: now,
        comment: body,
        pos: { x: 0.985, y: position ?? Math.min(0.9, 0.06 + existing * 0.08) },
      }
      store.put('annotations', a as unknown as Record<string, unknown>)
      return text(t(`Notiz auf ${pageRef(page)} angelegt [${a.id}].`, `Note added on ${pageRef(page)} [${a.id}].`))
    },
  )

  s.registerTool(
    'update_annotation',
    {
      title: t('Markierung/Notiz ändern', 'Edit highlight/note'),
      description: `Changes comment, colour, caption or privacy of a highlight, note or clip. Colours: ${colorHelp()}.`,
      inputSchema: {
        annotationId: z.string(),
        comment: z.string().optional(),
        color: z.enum(colorKeys).optional(),
        caption: z.string().optional().describe('Caption of a clip'),
        private: z.boolean().optional().describe('Private annotations never leave this computer via Git sync'),
        version: z.string().optional().describe(VERSION_HELP),
      },
    },
    async ({ annotationId, comment, color, caption, private: priv, version }) => {
      const a = store.get('annotations', annotationId) as unknown as Annotation | undefined
      if (!a) throw new Error(t('Annotation nicht gefunden.', 'Annotation not found.'))
      const body = replaceFields(annoBody(a), { ...(comment !== undefined && { comment }), ...(caption !== undefined && { caption }) }, version)
      const ch: Record<string, unknown> = { updatedAt: Date.now() }
      if (comment !== undefined) ch.comment = body.value.comment
      if (caption !== undefined) ch.caption = body.value.caption
      if (color) ch.color = color
      if (priv !== undefined) ch.private = priv
      store.patch('annotations', annotationId, ch)
      return text(`${t('Aktualisiert', 'Updated')}.${mergedNote(body.merged)} version: ${versionOf(body.value)}`)
    },
  )

  s.registerTool(
    'delete_annotation',
    { title: t('Markierung/Notiz löschen', 'Delete highlight/note'), description: 'Deletes a highlight, note or clip.', inputSchema: { annotationId: z.string() }, annotations: { destructiveHint: true } },
    async ({ annotationId }) => {
      if (!store.get('annotations', annotationId)) throw new Error(t('Annotation nicht gefunden.', 'Annotation not found.'))
      store.del('annotations', annotationId)
      return text(t('Gelöscht.', 'Deleted.'))
    },
  )

  s.registerTool(
    'update_brief',
    {
      title: t('Steckbrief ausfüllen', 'Fill in brief'),
      description: 'Sets fields of the brief (question = goal of the paper, why = state of research, method = approach, findings = results). Only the given fields change. Be thorough and give page numbers.',
      inputSchema: {
        paperId: z.string(),
        version: z.string().optional().describe(VERSION_HELP),
        ...Object.fromEntries(BRIEF_SCHEMA.map((f) => [f.key, z.string().optional().describe(`${tl(f.label)} ${tl(f.hint)}`)])),
      },
    },
    async ({ paperId, version, ...fields }: { paperId: string } & Record<string, string | undefined>) => {
      const p = paper(paperId)
      const r = replaceFields(p.brief, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<Brief>, version)
      touch(paperId, { brief: r.value })
      return text(t(`Steckbrief von „${p.title}“ aktualisiert.${mergedNote(r.merged)} version: ${versionOf(r.value)}`, `Brief of "${p.title}" updated.${mergedNote(r.merged)} version: ${versionOf(r.value)}`))
    },
  )

  s.registerTool(
    'update_paper',
    {
      title: t('Paper-Metadaten ändern', 'Edit paper metadata'),
      description: 'Changes title, authors ("First Last; …"), year, reading status (neu = new, lese = reading, gelesen = finished), tags, project or bibliographic details. The PDF file is renamed automatically.',
      inputSchema: {
        paperId: z.string(),
        title: z.string().optional(),
        authors: z.string().optional(),
        year: z.string().optional(),
        status: z.enum(['neu', 'lese', 'gelesen']).optional(),
        tags: z.array(z.string()).optional(),
        projectId: z.string().nullable().optional(),
        lastPage: z.number().int().min(1).optional().describe('Page where reading continues'),
        source: z
          .object({
            entryType: z.enum(['article', 'inproceedings', 'misc', 'book', 'phdthesis', 'techreport']),
            venue: z.string().describe('Journal, conference or publisher'),
            volume: z.string(),
            issue: z.string(),
            pages: z.string(),
            doi: z.string(),
            arxiv: z.string(),
            url: z.string(),
            citeKey: z.string().describe('Own citation key; empty = automatic'),
          })
          .partial()
          .optional()
          .describe('Bibliographic details; only the given fields change'),
      },
    },
    async ({ paperId, source, ...fields }) => {
      const p = paper(paperId)
      if (fields.projectId) project(fields.projectId)
      const ch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<Paper>
      if (source) ch.source = { ...p.source, ...source }
      touch(paperId, ch)
      const before = Object.keys(ch).map((k) => `${k}: ${JSON.stringify(p[k as keyof Paper])}`)
      return text(`${t('Paper aktualisiert. Vorher', 'Paper updated. Before')}: ${before.join(' · ') || '–'}`)
    },
  )

  s.registerTool(
    'add_link',
    {
      title: t('Bezug zwischen Papers', 'Link two papers'),
      description: `Creates a directed link: from <type> to. Types: ${LINK_TYPES.map((x) => `${x.key} = ${tl(x.label)}`).join(', ')}.`,
      inputSchema: {
        fromPaperId: z.string(),
        toPaperId: z.string(),
        type: z.enum(LINK_TYPES.map((x) => x.key) as [string, ...string[]]),
        note: z.string().optional().describe('Reason'),
      },
    },
    async ({ fromPaperId, toPaperId, type, note }) => {
      const a = paper(fromPaperId)
      const b = paper(toPaperId)
      if (a.id === b.id) throw new Error(t('Ein Paper kann keinen Bezug zu sich selbst haben.', 'A paper cannot be linked to itself.'))
      if (linksAll().some((l) => l.from === a.id && l.to === b.id && l.type === type)) return text(t('Dieser Bezug existiert bereits.', 'This link already exists.'))
      const l: PaperLink = { id: uid(), from: a.id, to: b.id, type: type as PaperLink['type'], note: note ?? '', evidenceId: null, createdAt: Date.now() }
      store.put('links', l as unknown as Record<string, unknown>)
      return text(t(`Bezug angelegt: „${a.title}“ ${tl(linkType(type).label)} „${b.title}“ [${l.id}]`, `Link created: "${a.title}" ${tl(linkType(type).label)} "${b.title}" [${l.id}]`))
    },
  )

  s.registerTool(
    'update_link',
    {
      title: t('Bezug ändern', 'Edit link'),
      description: `Changes type or note of a link between two papers. Types: ${LINK_TYPES.map((x) => x.key).join(', ')}.`,
      inputSchema: { linkId: z.string(), type: z.enum(LINK_TYPES.map((x) => x.key) as [string, ...string[]]).optional(), note: z.string().optional() },
    },
    async ({ linkId, type, note }) => {
      const l = store.get('links', linkId) as unknown as PaperLink | undefined
      if (!l) throw new Error(t('Bezug nicht gefunden.', 'Link not found.'))
      store.patch('links', linkId, { ...(type && { type }), ...(note !== undefined && { note }) })
      return text(`${t('Bezug aktualisiert. Vorher', 'Link updated. Before')}: ${l.type}${l.note ? ` – ${l.note}` : ''}`)
    },
  )

  s.registerTool(
    'delete_link',
    { title: t('Bezug löschen', 'Delete link'), description: 'Deletes a link between papers.', inputSchema: { linkId: z.string() }, annotations: { destructiveHint: true } },
    async ({ linkId }) => {
      if (!store.get('links', linkId)) throw new Error(t('Bezug nicht gefunden.', 'Link not found.'))
      store.del('links', linkId)
      return text(t('Bezug gelöscht.', 'Link deleted.'))
    },
  )

  s.registerTool(
    'create_project',
    { title: t('Projekt anlegen', 'Create project'), description: 'Creates a new project.', inputSchema: { name: z.string().min(1), description: z.string().optional(), deadline: z.string().optional().describe('yyyy-mm-dd') } },
    async ({ name, description, deadline }) => {
      const now = Date.now()
      const pr: Project = { id: uid(), name, description: description ?? '', deadline: deadline ?? '', notebook: '', createdAt: now, updatedAt: now }
      store.put('projects', pr as unknown as Record<string, unknown>)
      return text(t(`Projekt „${name}“ angelegt [${pr.id}].`, `Project "${name}" created [${pr.id}].`))
    },
  )

  s.registerTool(
    'update_notebook',
    {
      title: t('Projekt-Notizbuch schreiben', 'Write project notebook'),
      description: 'Appends to (append) or replaces (replace) the synthesis notebook of a project (Markdown).',
      inputSchema: { projectId: z.string(), text: z.string(), mode: z.enum(['append', 'replace']).default('append'), version: z.string().optional().describe('Only for replace: ' + VERSION_HELP) },
    },
    async ({ projectId, text: body, mode, version }) => {
      const pr = project(projectId)
      const old = pr.notebook ?? ''
      const r = mode === 'replace' ? replaceText(old, body, version) : { value: [old.trimEnd(), body].filter(Boolean).join('\n\n'), merged: false }
      store.patch('projects', projectId, { notebook: r.value, updatedAt: Date.now() })
      return text(`${t('Notizbuch aktualisiert', 'Notebook updated')}.${mergedNote(r.merged)} version: ${versionOf(r.value)}`)
    },
  )

  /* ---------------- LaTeX-Projekt ---------------- */

  s.registerTool(
    'latex_list_files',
    { title: t('LaTeX-Dateien auflisten', 'List LaTeX files'), description: 'Files of the LaTeX project. Creates it from the template if createIfMissing is true.', inputSchema: { projectId: z.string(), createIfMissing: z.boolean().default(false) }, annotations: { readOnlyHint: false } },
    async ({ projectId, createIfMissing }) => {
      const pr = project(projectId)
      if (!latex.hasProject(projectId)) {
        if (!createIfMissing) return text(t('Noch kein LaTeX-Projekt. Mit createIfMissing=true aus der Vorlage anlegen.', 'No LaTeX project yet. Create it from the template with createIfMissing=true.'))
        latex.initProject(projectId, pr.name)
      }
      return text(latex.listFiles(projectId).map((f) => `- ${f.path} (${f.text ? t('Text', 'text') : t('Datei', 'file')}, ${f.size} B)`).join('\n') + t('\n\nliteratur.bib wird automatisch aus der Bibliothek erzeugt; Zitierschlüssel siehe get_citation.', '\n\nliteratur.bib is generated from the library; citation keys: see get_citation.'))
    },
  )

  s.registerTool(
    'latex_read_file',
    { title: t('LaTeX-Datei lesen', 'Read LaTeX file'), description: 'Content of a text file in the LaTeX project (e.g. main.tex).', inputSchema: { projectId: z.string(), path: z.string() }, annotations: { readOnlyHint: true } },
    async ({ projectId, path }) => {
      const body = latex.readProjectFile(projectId, path).toString('utf8')
      return text(body, `version: ${versionOf(body)}`)
    },
  )

  s.registerTool(
    'latex_write_file',
    {
      title: t('LaTeX-Datei schreiben', 'Write LaTeX file'),
      description: 'Creates or replaces a text file in the LaTeX project. Put new chapters in the chapter folder (see latex_list_files) and set addToMain=true to \\\\input them in main.tex. Cite with \\\\citep[p.~3]{key}.',
      inputSchema: { projectId: z.string(), path: z.string(), content: z.string(), addToMain: z.boolean().default(false), version: z.string().optional().describe(VERSION_HELP) },
    },
    async ({ projectId, path, content, addToMain, version }) => {
      const pr = project(projectId)
      if (!latex.hasProject(projectId)) latex.initProject(projectId, pr.name)
      const old = latex.listFiles(projectId).some((f) => f.path === path) ? latex.readProjectFile(projectId, path).toString('utf8') : ''
      const r = replaceText(old, content, version)
      latex.writeProjectFile(projectId, path, r.value)
      if (addToMain && path.endsWith('.tex') && path !== 'main.tex') {
        const main = latex.readProjectFile(projectId, 'main.tex').toString('utf8')
        const ref = path.replace(/\.tex$/, '')
        if (!main.includes(`\\input{${ref}}`)) {
          const at = main.search(/\\bibliographystyle|\\bibliography\{|\\printbibliography|\\end\{document\}/)
          latex.writeProjectFile(projectId, 'main.tex', at === -1 ? main + `\\input{${ref}}\n` : main.slice(0, at) + `\\input{${ref}}\n` + main.slice(at))
        }
      }
      return text(`${path} ${t('gespeichert', 'saved')}.${mergedNote(r.merged)} version: ${versionOf(r.value)}. ${t('Mit latex_compile prüfen.', 'Check with latex_compile.')}`)
    },
  )

  s.registerTool(
    'latex_compile',
    { title: t('LaTeX kompilieren', 'Compile LaTeX'), description: 'Compiles the LaTeX project and returns errors/warnings with file and line.', inputSchema: { projectId: z.string() } },
    async ({ projectId }) => {
      const r = await latex.compile(projectId)
      const issues = r.issues.map((i) => `- ${i.level === 'error' ? t('FEHLER', 'ERROR') : t('Warnung', 'Warning')} ${i.file || 'main.tex'}:${i.line}: ${i.message}`).join('\n')
      return text(`${r.ok ? t('Erfolgreich', 'Successful') : r.hasPdf ? t('PDF erzeugt, aber mit Problemen', 'PDF created, but with problems') : t('Fehlgeschlagen', 'Failed')} (${r.engine}, ${(r.ms / 1000).toFixed(1)} s)\n${issues || t('Keine Fehler oder Warnungen.', 'No errors or warnings.')}${r.hasPdf ? `\nPDF: ${base}/api/latex/${projectId}/pdf` : ''}`)
    },
  )

  s.registerTool(
    'find_similar_papers',
    { title: t('Ähnliche Papers', 'Similar papers'), description: 'Papers with similar content (shared characteristic terms) – candidates for links of type related.', inputSchema: { paperId: z.string(), projectId: z.string().optional() }, annotations: { readOnlyHint: true } },
    async ({ paperId, projectId }) => {
      paper(paperId)
      const ids = (projectId ? store.where('papers', 'projectId', [projectId]) : store.all('papers')).map((p) => String(p.id))
      const byId = new Map(papers().map((p) => [p.id, p]))
      const sim = similarPapers(paperId, ids)
      return text(sim.length ? sim.map((x) => `- [${x.paperId}] ${byId.get(x.paperId)?.title} – ${t('Ähnlichkeit', 'similarity')} ${Math.round(x.score * 100)} %, ${t('gemeinsam', 'shared')}: ${x.shared.join(', ')}`).join('\n') : t('Keine ähnlichen Papers gefunden.', 'No similar papers found.'))
    },
  )

  registerExtraTools(s)
  registerManageTools(s, base)
  registerGraphicTools(s)
  return s
}

/** Stateless Streamable-HTTP: pro Anfrage ein frischer Server + Transport. */
export async function handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown) {
  const server = buildMcpServer(`http://${req.headers.host ?? 'localhost:5199'}`)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => {
    transport.close()
    server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}
