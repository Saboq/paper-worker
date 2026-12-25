import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { findDuplicate, parseBibtex, parseCslJson, parseRis } from '../src/bibimport.ts'
import { citeInline } from '../src/cite.ts'
import { isLang, lang, setLang, t } from '../src/lang.ts'
import { emptySource, type Annotation } from '../src/model.ts'
import * as backups from './backups.ts'
import * as gitsync from './gitsync.ts'
import { attachPdf, ingestPdf } from './ingest.ts'
import * as latex from './latex.ts'
import { confirmName, paper, papers, project, sh, text } from './mcp-lib.ts'
import { paperWithoutPdf } from './mcp-extra.ts'
import { findOpenAccess } from './openaccess.ts'
import * as store from './store.ts'

/** Dateien hochladen, Bestand verwalten und aufräumen – alles, was sonst nur in der App ginge. */

/**
 * Der Server liest nie selbst einen Pfad, den ein Agent nennt: Sonst käme der Agent über ihn an Dateien, die er
 * selbst nicht lesen darf. Stattdessen bekommt er einen Befehl, der mit seinen eigenen Rechten läuft.
 */
const decode = (base64: string) => Buffer.from(base64.replace(/^data:[^,]*,/, ''), 'base64')
const runThis = () => t('Führe diesen Befehl in der Shell aus, er lädt die Datei hoch:', 'Run this command in the shell to upload the file:')

export function registerManageTools(s: McpServer, base: string) {
  /* ---------------- Hochladen ---------------- */

  s.registerTool(
    'upload_paper',
    {
      title: t('PDF hochladen', 'Upload PDF'),
      description:
        'Adds a PDF from this computer to the library: extracts the text, fetches metadata and names the file. ' +
        'Give path (absolute): you get a ready-made curl command – run it in your shell; it uploads the file without passing it through the conversation. ' +
        'base64 is meant for small files when you have no shell. With paperId the PDF is attached to an existing entry. For PDFs on the web use import_paper.',
      inputSchema: {
        path: z.string().optional().describe('Absolute path of the PDF'),
        base64: z.string().optional(),
        fileName: z.string().optional(),
        projectId: z.string().optional(),
        paperId: z.string().optional().describe('Attach the PDF to this existing paper'),
        replace: z.boolean().default(false).describe('With paperId: replace a PDF that is already there'),
      },
    },
    async ({ path, base64, fileName, projectId, paperId, replace }) => {
      if (projectId) project(projectId)
      if (paperId) paper(paperId)
      if (!path && !base64) throw new Error(t('Bitte path oder base64 angeben.', 'Please give path or base64.'))
      const name = fileName || (path ? basename(path) : 'paper.pdf')
      if (!base64) {
        const q = new URLSearchParams({ name, ...(projectId && { projectId }), ...(paperId && { paperId }), ...(replace && { replace: '1' }) })
        return text(
          runThis() +
            `\n\ncurl -sS -X POST -H 'Content-Type: application/pdf' --data-binary @${sh(path!)} ${sh(`${base}/api/upload?${q}`)}`,
        )
      }
      const bytes = decode(base64)
      if (paperId) {
        const p = await attachPdf(paperId, bytes, replace)
        return text(`${t('PDF hinterlegt', 'PDF attached')}: [${p.id}] ${p.title} – ${p.pageCount} ${t('Seiten', 'pages')}`)
      }
      const r = await ingestPdf(bytes, { fileName: name, projectId: projectId ?? null })
      return text(`${r.duplicate ? t('Schon vorhanden', 'Already in the library') : t('Hochgeladen', 'Uploaded')}: [${r.paper.id}] ${r.paper.title} ${citeInline(r.paper)} – ${r.paper.pageCount} ${t('Seiten', 'pages')}`)
    },
  )

  s.registerTool(
    'import_references',
    {
      title: t('Literaturliste importieren', 'Import reference list'),
      description: 'Creates entries from BibTeX, RIS or CSL-JSON text (e.g. a Zotero export). Existing works are recognised by DOI, arXiv ID or title and only missing details are filled in. PDFs can be added afterwards with upload_paper (paperId).',
      inputSchema: { content: z.string().min(5), format: z.enum(['bibtex', 'ris', 'csl-json']).default('bibtex'), projectId: z.string().optional() },
    },
    async ({ content, format, projectId }) => {
      if (projectId) project(projectId)
      const entries = (format === 'ris' ? parseRis : format === 'csl-json' ? parseCslJson : parseBibtex)(content)
      if (!entries.length) throw new Error(t('Keine Einträge erkannt.', 'No entries recognised.'))
      const lines = entries.map((e) => {
        const given = Object.fromEntries(Object.entries(e.source).filter(([, v]) => v))
        const dup = findDuplicate(e, papers())
        if (!dup) {
          const p = paperWithoutPdf(projectId ?? null, { title: e.title, authors: e.authors, year: e.year, tags: e.tags, source: { ...emptySource(), ...given } })
          return `- ${t('neu', 'new')}: [${p.id}] ${p.title}`
        }
        const source = { ...dup.source, ...Object.fromEntries(Object.entries(given).filter(([k]) => !dup.source[k as keyof typeof dup.source])) }
        store.patch('papers', dup.id, { source, ...(!dup.authors && { authors: e.authors }), ...(!dup.year && { year: e.year }) })
        return `- ${t('schon vorhanden, ergänzt', 'already there, completed')}: [${dup.id}] ${dup.title}`
      })
      return text(lines.join('\n'))
    },
  )

  s.registerTool(
    'update_citation_counts',
    {
      title: t('Zitationszahlen aktualisieren', 'Update citation counts'),
      description: 'Fetches current citation counts from Semantic Scholar for papers whose count is older than a week.',
      inputSchema: { projectId: z.string().optional(), max: z.number().int().min(1).max(100).default(30) },
      annotations: { openWorldHint: true },
    },
    async ({ projectId, max }) => {
      if (projectId) project(projectId)
      const todo = papers()
        .filter((p) => (!projectId || p.projectId === projectId) && Date.now() - (p.citationCountAt ?? 0) > 7 * 864e5)
        .slice(0, max)
      const lines: string[] = []
      for (const p of todo) {
        const r = await findOpenAccess({ doi: p.source.doi || undefined, arxiv: p.source.arxiv || undefined, title: p.title }).catch(() => null)
        if (typeof r?.citationCount !== 'number') continue
        store.patch('papers', p.id, { citationCount: r.citationCount, citationCountAt: Date.now() })
        lines.push(`- ${p.title}: ${r.citationCount}`)
      }
      return text(`${lines.length}/${todo.length} ${t('aktualisiert', 'updated')}\n${lines.join('\n')}`)
    },
  )

  /* ---------------- Ansehen ---------------- */

  s.registerTool(
    'get_clip_image',
    { title: t('Ausschnitt ansehen', 'View clip'), description: 'Returns the image of a clip (figure, table or equation cut out of the PDF).', inputSchema: { annotationId: z.string() }, annotations: { readOnlyHint: true } },
    async ({ annotationId }) => {
      const a = store.get('annotations', annotationId) as unknown as Annotation | undefined
      const m = /^data:(image\/[\w+.-]+);base64,(.+)$/s.exec(a?.image ?? '')
      if (!m) throw new Error(t('Zu dieser ID gibt es kein Bild.', 'There is no image for this ID.'))
      return { content: [{ type: 'image' as const, mimeType: m[1], data: m[2] }] }
    },
  )

  /* ---------------- Löschen ---------------- */

  s.registerTool(
    'delete_project',
    {
      title: t('Projekt löschen', 'Delete project'),
      description: 'Deletes a project with its notebook and LaTeX files for good. Its papers stay in the library without a project unless deletePapers is true. Ask the user first and consider create_backup.',
      inputSchema: { projectId: z.string(), confirmName: z.string().describe('Exact project name, as confirmation'), deletePapers: z.boolean().default(false) },
      annotations: { destructiveHint: true },
    },
    async ({ projectId, confirmName: given, deletePapers }) => {
      const pr = project(projectId)
      confirmName(given, pr.name)
      const mine = papers().filter((p) => p.projectId === projectId)
      for (const p of mine) {
        if (deletePapers) store.deletePaper(p.id)
        else store.patch('papers', p.id, { projectId: null })
      }
      gitsync.disconnect(projectId)
      latex.deleteProject(projectId)
      store.delWhere('diagrams', 'projectId', [projectId])
      store.del('projects', projectId)
      return text(`${t('Projekt gelöscht', 'Project deleted')}: ${pr.name}. ${mine.length} ${deletePapers ? t('Papers mitgelöscht.', 'papers deleted with it.') : t('Papers bleiben ohne Projekt erhalten.', 'papers kept without a project.')}`)
    },
  )

  s.registerTool(
    'latex_rename_file',
    { title: t('LaTeX-Datei umbenennen', 'Rename LaTeX file'), description: 'Renames or moves a file in the LaTeX project. \\input lines that point to it must be adjusted separately.', inputSchema: { projectId: z.string(), from: z.string(), to: z.string() } },
    async ({ projectId, from, to }) => {
      project(projectId)
      if (from === 'main.tex') throw new Error(t('main.tex kann nicht umbenannt werden.', 'main.tex cannot be renamed.'))
      latex.renameProjectFile(projectId, from, to)
      return text(`${from} → ${to}`)
    },
  )

  s.registerTool(
    'latex_upload_file',
    {
      title: t('Datei ins LaTeX-Projekt laden', 'Upload file to the LaTeX project'),
      description: 'Puts an image, PDF or other file into the LaTeX project. Give localPath (absolute): you get a ready-made curl command to run in your shell. base64 is for small files. An existing file is only replaced with replace=true.',
      inputSchema: { projectId: z.string(), path: z.string().describe('Target path in the project, e.g. figures/overview.png'), localPath: z.string().optional(), base64: z.string().optional(), replace: z.boolean().default(false) },
    },
    async ({ projectId, path, localPath, base64, replace }) => {
      const pr = project(projectId)
      if (!localPath && !base64) throw new Error(t('Bitte localPath oder base64 angeben.', 'Please give localPath or base64.'))
      if (!latex.hasProject(projectId)) latex.initProject(projectId, pr.name)
      if (!replace && existsSync(latex.safePath(projectId, path).full)) throw new Error(t(`${path} gibt es schon. Zum Ersetzen replace=true angeben.`, `${path} already exists. Pass replace=true to replace it.`))
      if (!base64)
        return text(
          runThis() +
            `\n\ncurl -sS -X PUT -H 'Content-Type: application/octet-stream' --data-binary @${sh(localPath!)} ${sh(`${base}/api/latex/${projectId}/file?path=${encodeURIComponent(path)}`)}`,
        )
      const bytes = decode(base64)
      latex.writeProjectFile(projectId, path, bytes)
      return text(`${path}: ${bytes.length} B`)
    },
  )

  /* ---------------- Backups ---------------- */

  s.registerTool(
    'restore_backup',
    {
      title: t('Backup wiederherstellen', 'Restore backup'),
      description: 'Replaces the whole library (database, PDFs, LaTeX) with a backup. The current state is backed up first. Only on explicit request of the user.',
      inputSchema: { name: z.string().describe('From list_backups'), confirm: z.string().describe('Repeat the name, as confirmation') },
      annotations: { destructiveHint: true },
    },
    async ({ name, confirm }) => {
      confirmName(confirm, name)
      const safety = backups.restoreBackup(name)
      return text(`${t('Wiederhergestellt', 'Restored')}: ${name}. ${t('Der vorherige Stand liegt als Backup bereit', 'The previous state is available as backup')}: ${safety.name}`)
    },
  )

  s.registerTool(
    'delete_backup',
    { title: t('Backup löschen', 'Delete backup'), description: 'Deletes one backup for good. Only on explicit request of the user.', inputSchema: { name: z.string(), confirm: z.string().describe('Repeat the name, as confirmation') }, annotations: { destructiveHint: true } },
    async ({ name, confirm }) => {
      confirmName(confirm, name)
      backups.deleteBackup(name)
      return text(`${t('Backup gelöscht', 'Backup deleted')}: ${name}`)
    },
  )

  /* ---------------- Git-Verbindung ---------------- */

  s.registerTool(
    'get_project_repo',
    { title: t('Git-Verbindung ansehen', 'View Git connection'), description: 'Shows the connected Git repository of a project, the last sync and errors. The access token is never returned.', inputSchema: { projectId: z.string() }, annotations: { readOnlyHint: true } },
    async ({ projectId }) => {
      project(projectId)
      const r = gitsync.status(projectId)
      return text(r ? JSON.stringify(r, null, 1) : t('Kein Repository verbunden.', 'No repository connected.'))
    },
  )

  s.registerTool(
    'connect_project_repo',
    {
      title: t('Mit Git-Repository verbinden', 'Connect Git repository'),
      description: 'Connects a project with a Git repository over HTTPS or changes branch/folder. Never ask for the access token: the user enters it in the app (project → Git).',
      inputSchema: { projectId: z.string(), url: z.string(), branch: z.string().default('main'), folder: z.string().default('') },
    },
    async ({ projectId, url, branch, folder }) => {
      project(projectId)
      const r = await gitsync.configure(projectId, { url, branch, folder })
      return text(`${t('Verbunden', 'Connected')}: ${r.url} (${r.branch})${r.hasToken ? '' : `. ${t('Das Zugangstoken trägt die Nutzer:in in der App ein (Projekt → Git).', 'The user enters the access token in the app (project → Git).')}`}`)
    },
  )

  s.registerTool(
    'disconnect_project_repo',
    { title: t('Git-Verbindung trennen', 'Disconnect Git repository'), description: 'Removes connection and stored token. The repository itself and the project stay untouched.', inputSchema: { projectId: z.string() }, annotations: { destructiveHint: true } },
    async ({ projectId }) => {
      project(projectId)
      gitsync.disconnect(projectId)
      return text(t('Verbindung getrennt.', 'Disconnected.'))
    },
  )

  /* ---------------- Sprache ---------------- */

  s.registerTool(
    'set_language',
    { title: t('Sprache', 'Language'), description: 'Language of citations, reports, templates and tool answers: de or en. The app has its own switch at the bottom of the sidebar.', inputSchema: { language: z.enum(['de', 'en']) } },
    async ({ language }) => {
      if (isLang(language)) setLang(language)
      store.saveSetting('lang', language)
      return text(`${t('Sprache', 'Language')}: ${lang()}`)
    },
  )
}

