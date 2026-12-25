import * as gitsync from './gitsync.ts'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize, resolve } from 'node:path'
import * as backups from './backups.ts'
import { INBOX_DIR, watchInbox } from './inbox.ts'
import { attachPdf, ingestPdf, startIngestSweeper } from './ingest.ts'
import { fetchPdf } from './net.ts'
import { citationsOfAny as citationsOf, findOpenAccess as lookupS2 } from './openaccess.ts'
import { search as fulltextSearch, similarPapers } from './search.ts'
import * as latex from './latex.ts'
import { toPng, type Spec } from './graphics.ts'
import { handleMcp } from './mcp.ts'
import { graphicToLatex } from './mcp-graphics.ts'
import type { Diagram, Project } from '../src/model.ts'
import { analyze, missingReferences, suggestedLinks } from './refs.ts'
import * as store from './store.ts'
import { isLang, lang, setLang, t } from '../src/lang.ts'

/**
 * Paper Worker – Server
 *  /api/...   REST-Zugriff auf die Daten (vom Browser genutzt)
 *  /api/events  Server-Sent Events: Live-Updates an alle offenen Tabs
 *  /mcp       MCP-Endpunkt für Agenten auf diesem Rechner (Claude, Codex, Cursor …)
 *  /          Weboberfläche (Produktion: dist/, Entwicklung: Vite-Middleware)
 */
const PORT = Number(process.env.PORT ?? 5199)
const HOST = process.env.HOST ?? '127.0.0.1'
const DEV = process.env.NODE_ENV !== 'production'
/** Erlaubte Hostnamen (Schutz vor DNS-Rebinding). Weitere per ALLOWED_HOSTS=paper.example.org,… */
const ALLOWED_HOSTS = new Set(
  ['localhost', '127.0.0.1', '[::1]', ...(process.env.ALLOWED_HOSTS ?? '').split(',')].map((h) => h.trim().toLowerCase()).filter(Boolean),
)
const DIST = resolve(import.meta.dirname, '../dist')

const MAX_JSON = 25 * 1024 * 1024 // Ausschnitt-Bilder können groß sein
const MAX_PDF = 300 * 1024 * 1024

class HttpError extends Error {
  status: number
  constructor(status: number, msg: string) {
    super(msg)
    this.status = status
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        fail(new HttpError(413, t('Anfrage zu groß', 'Request too large')))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => ok(Buffer.concat(chunks)))
    req.on('error', fail)
  })
}
const readJson = async (req: IncomingMessage) => {
  const b = await readBody(req, MAX_JSON)
  return b.length ? JSON.parse(b.toString('utf8')) : undefined
}

const json = (res: ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(data))
}

/* ---------------- REST ---------------- */

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1) // ohne "api"
  const method = req.method ?? 'GET'

  if (parts[0] === 'health') return json(res, 200, { ok: true, ...store.stats() })

  if (parts[0] === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    res.write('retry: 2000\n\n')
    const on = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`)
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
    store.changes.on('change', on)
    req.on('close', () => {
      clearInterval(ping)
      store.changes.off('change', on)
    })
    return
  }

  // PDFs: /api/files[/:id]
  if (parts[0] === 'files') {
    const id = parts[1]
    if (!id && method === 'GET') return json(res, 200, store.listFiles())
    if (!id) throw new HttpError(400, t('ID fehlt', 'ID missing'))
    if (method === 'GET') {
      const f = store.fileInfo(id)
      const path = f && store.filePath(f.name)
      if (!f || !path || !existsSync(path)) throw new HttpError(404, t('PDF nicht gefunden', 'PDF not found'))
      const disp = url.searchParams.has('download') ? 'attachment' : 'inline'
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': statSync(path).size,
        'Content-Disposition': `${disp}; filename="${f.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        'X-File-Name': encodeURIComponent(f.name),
        'Cache-Control': 'no-cache',
      })
      return void createReadStream(path).pipe(res)
    }
    if (method === 'PUT') {
      const bytes = await readBody(req, MAX_PDF)
      if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new HttpError(400, t('Keine PDF-Datei', 'Not a PDF file'))
      store.saveFile(id, bytes)
      return json(res, 200, store.fileInfo(id))
    }
    if (method === 'DELETE') {
      store.deleteFile(id)
      return json(res, 200, { ok: true })
    }
  }

  // PDF hochladen und fertig verarbeiten (für Agenten und Skripte): POST /api/upload?name=…&projectId=…[&paperId=…&replace=1]
  if (parts[0] === 'upload' && method === 'POST') {
    const p = url.searchParams
    const projectId = p.get('projectId') || null
    if (projectId && !store.get('projects', projectId)) throw new HttpError(404, t('Projekt nicht gefunden', 'Project not found'))
    const bytes = await readBody(req, MAX_PDF)
    try {
      const r = p.get('paperId')
        ? { paper: await attachPdf(p.get('paperId')!, bytes, p.get('replace') === '1'), duplicate: false }
        : await ingestPdf(bytes, { fileName: (p.get('name') || 'paper.pdf').split(/[\\/]/).pop()!, projectId })
      return json(res, 200, { id: r.paper.id, title: r.paper.title, authors: r.paper.authors, year: r.paper.year, pages: r.paper.pageCount, duplicate: r.duplicate })
    } catch (e) {
      throw new HttpError(422, e instanceof Error ? e.message : String(e))
    }
  }

  // PDF von einer externen Adresse holen (Browser-Import, Open Access) – SSRF-geschützt
  if (parts[0] === 'fetch-pdf' && method === 'POST') {
    const { url: target } = ((await readJson(req)) ?? {}) as { url?: string }
    if (!target) throw new HttpError(400, t('URL fehlt', 'URL missing'))
    try {
      const { bytes, finalUrl } = await fetchPdf(target)
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': bytes.length, 'X-Final-Url': encodeURIComponent(finalUrl) })
      return void res.end(bytes)
    } catch (e) {
      throw new HttpError(422, e instanceof Error ? e.message : String(e))
    }
  }
  // Open Access & Zitationen (Semantic Scholar, arXiv, Unpaywall)
  if (parts[0] === 'openaccess' && method === 'POST') {
    const q = ((await readJson(req)) ?? {}) as { doi?: string; arxiv?: string; title?: string }
    try {
      if (parts[1] === 'find') return json(res, 200, await lookupS2(q))
      if (parts[1] === 'citations') return json(res, 200, await citationsOf(q))
    } catch (e) {
      throw new HttpError(502, e instanceof Error ? e.message : String(e))
    }
  }
  // Intelligente Volltextsuche & ähnliche Papers
  if (parts[0] === 'search' && method === 'POST') {
    const b = ((await readJson(req)) ?? {}) as { query?: string; paperIds?: string[] }
    const ids = b.paperIds?.length ? b.paperIds : store.all('papers').map((p) => String(p.id))
    return json(res, 200, fulltextSearch(b.query ?? '', ids))
  }
  if (parts[0] === 'similar' && parts[1] && method === 'GET') {
    const scope = url.searchParams.get('projectId')
    const ids = (scope ? store.where('papers', 'projectId', [scope]) : store.all('papers')).map((p) => String(p.id))
    return json(res, 200, similarPapers(parts[1], ids))
  }
  if (parts[0] === 'settings') {
    if (method === 'PUT') {
      const b = ((await readJson(req)) ?? {}) as { lang?: string }
      if (!isLang(b.lang)) throw new HttpError(400, 'lang: de | en')
      setLang(b.lang)
      store.saveSetting('lang', b.lang)
    }
    // null: noch nichts gewählt, dann bestimmt der Browser die Sprache
    return json(res, 200, { lang: store.setting('lang') ?? (isLang(process.env.APP_LANG) ? process.env.APP_LANG : null) })
  }
  if (parts[0] === 'inbox' && method === 'GET') return json(res, 200, { dir: process.env.INBOX_DIR ? INBOX_DIR : t('inbox (im Daten-Ordner)', 'inbox (in the data folder)') })

  // Backups: /api/backups[/:name[/restore]]
  if (parts[0] === 'backups') {
    const name = parts[1] ? decodeURIComponent(parts[1]) : ''
    try {
      if (!name && method === 'GET') return json(res, 200, { backups: backups.listBackups(), dir: backups.BACKUP_DIR === resolve(store.DATA_DIR, 'backups') ? t('im Daten-Volume', 'in the data volume') : backups.BACKUP_DIR })
      if (!name && method === 'POST') return json(res, 200, backups.createBackup('manuell'))
      if (name && parts[2] === 'restore' && method === 'POST') return json(res, 200, { ok: true, safety: backups.restoreBackup(name) })
      if (name && method === 'DELETE') {
        backups.deleteBackup(name)
        return json(res, 200, { ok: true })
      }
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : String(e))
    }
  }

  // LaTeX-Projekte: /api/latex/:projectId/...
  if (parts[0] === 'repo' && parts[1]) {
    const pid = decodeURIComponent(parts[1])
    if (parts[2] === 'sync' && method === 'POST') return json(res, 200, await gitsync.sync(pid))
    if (!parts[2] && method === 'GET') return json(res, 200, { repo: gitsync.status(pid) })
    if (!parts[2] && method === 'PUT') return json(res, 200, { repo: await gitsync.configure(pid, ((await readJson(req)) ?? {}) as Record<string, unknown>) })
    if (!parts[2] && method === 'DELETE') return gitsync.disconnect(pid), json(res, 200, { ok: true })
    throw new HttpError(405, t('Methode nicht erlaubt', 'Method not allowed'))
  }
  // Grafiken: als Bild und als Datei im LaTeX-Projekt
  if (parts[0] === 'graphics' && parts[1]) {
    const g = store.get('diagrams', parts[1]) as unknown as Diagram | undefined
    if (!g) throw new HttpError(404, t('Grafik nicht gefunden', 'Graphic not found'))
    if (parts[2] === 'png' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      return void res.end(await toPng({ spec: g.spec as Spec | undefined, svg: g.svg }, 3000))
    }
    if (parts[2] === 'latex' && method === 'POST') {
      const pr = store.get('projects', String(((await readJson(req)) as { projectId?: string })?.projectId)) as unknown as Project | undefined
      if (!pr) throw new HttpError(404, t('Projekt nicht gefunden', 'Project not found'))
      return json(res, 200, await graphicToLatex(g, pr))
    }
    throw new HttpError(405, t('Methode nicht erlaubt', 'Method not allowed'))
  }
  if (parts[0] === 'latex' && parts[1]) return latexApi(req, res, url, parts[1], parts[2] ?? '')

  // Literaturverzeichnis-Analyse
  if (parts[0] === 'refs' && parts[1] && method === 'GET') return json(res, 200, analyze(parts[1]))
  if (parts[0] === 'projects' && parts[2] === 'missing-references' && method === 'GET')
    return json(res, 200, missingReferences(parts[1], Number(url.searchParams.get('min') ?? 2)))
  if (parts[0] === 'projects' && parts[2] === 'suggested-links' && method === 'GET') return json(res, 200, suggestedLinks(parts[1]))

  // Generische Tabellen: /api/:table[/:id | /bulk | /delete]
  const tbl = parts[0]
  if (!tbl || !store.isTable(tbl)) throw new HttpError(404, t('Unbekannte Ressource', 'Unknown resource'))
  const id = parts[1] ? decodeURIComponent(parts[1]) : ''

  if (!id && method === 'GET') {
    for (const [k, v] of url.searchParams) {
      const field = k.replace(/__in$/, '')
      if (!store.isField(field)) continue
      const values = k.endsWith('__in') ? (JSON.parse(v) as unknown[]) : [JSON.parse(v)]
      return json(res, 200, store.where(tbl, field, values))
    }
    return json(res, 200, store.all(tbl))
  }
  if (id === 'bulk' && method === 'POST') {
    store.bulkPut(tbl, (await readJson(req)) ?? [])
    return json(res, 200, { ok: true })
  }
  if (id === 'delete' && method === 'POST') {
    const b = (await readJson(req)) as { field?: string; values?: unknown[]; ids?: string[] }
    if (b.ids) store.delIds(tbl, b.ids)
    else if (b.field && b.values) store.delWhere(tbl, b.field, b.values)
    return json(res, 200, { ok: true })
  }
  if (id && method === 'GET') {
    const d = store.get(tbl, id)
    return d ? json(res, 200, d) : json(res, 404, null)
  }
  if (id && method === 'PUT') return json(res, 200, store.put(tbl, await readJson(req)))
  if (id && method === 'PATCH') {
    const { $base, ...changes } = ((await readJson(req)) ?? {}) as Record<string, unknown>
    if ($base && typeof $base === 'object') return json(res, 200, store.patchFrom(tbl, id, changes, $base as Record<string, unknown>))
    return json(res, 200, { updated: store.patch(tbl, id, changes) })
  }
  if (id && method === 'DELETE') {
    store.del(tbl, id)
    return json(res, 200, { ok: true })
  }
  throw new HttpError(405, t('Methode nicht erlaubt', 'Method not allowed'))
}

/* ---------------- Schutz: DNS-Rebinding, CSRF ---------------- */

const hostName = (h: string | undefined) => (h ?? '').toLowerCase().replace(/:\d+$/, '')

/** Nur bekannte Hostnamen – eine fremde Domain, die per DNS-Rebinding auf 127.0.0.1 zeigt, wird abgewiesen. */
const hostAllowed = (req: IncomingMessage) => ALLOWED_HOSTS.has(hostName(req.headers.host))

/** Browser-Anfragen müssen von der eigenen Oberfläche stammen (Origin = eigener Host). */
function sameOrigin(req: IncomingMessage) {
  const origin = req.headers.origin
  if (!origin) return true // keine Browser-Anfrage (curl, MCP-Clients) bzw. same-origin GET
  try {
    return new URL(origin).host.toLowerCase() === (req.headers.host ?? '').toLowerCase()
  } catch {
    return false
  }
}

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Schreibende API-Aufrufe brauchen einen Content-Type, den ein HTML-Formular einer fremden Seite
 * nicht ohne CORS-Preflight senden kann (application/json bzw. application/pdf) – CSRF-Schutz.
 */
function contentTypeOk(req: IncomingMessage) {
  if (req.method === 'DELETE' || req.method === 'PATCH' || req.method === 'PUT') return true // nicht-einfache Methoden → Browser erzwingen einen Preflight, den wir nicht beantworten
  // Diese drei Typen darf ein fremdes HTML-Formular ohne Preflight senden → für POST verboten
  const ct = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  return !!ct && !['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded'].includes(ct)
}

/* ---------------- LaTeX ---------------- */

const versionOf = (data: Buffer | string) => createHash('sha256').update(data).digest('hex').slice(0, 32)

async function latexApi(req: IncomingMessage, res: ServerResponse, url: URL, pid: string, action: string) {
  const method = req.method ?? 'GET'
  const q = (k: string) => url.searchParams.get(k) ?? ''
  try {
    if (action === 'files' && method === 'GET') return json(res, 200, { files: latex.listFiles(pid), engine: latex.engine().engine, exists: latex.hasProject(pid) })
    if (action === 'init' && method === 'POST') {
      const b = ((await readJson(req)) ?? {}) as { title?: string; author?: string }
      latex.initProject(pid, b.title || 'Survey', b.author ?? '')
      return json(res, 200, { ok: true })
    }
    if (action === 'file') {
      const path = q('path')
      if (method === 'GET') {
        const data = latex.readProjectFile(pid, path)
        const isText = /\.(tex|bib|sty|cls|bst|txt|md|cfg)$/i.test(path)
        // Projektdateien nie als aktive Inhalte im App-Kontext ausführen (SVG/HTML könnten Skripte enthalten)
        res.writeHead(200, {
          'Content-Type': isText ? 'text/plain; charset=utf-8' : mimeFor(path),
          'Content-Disposition': isText ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(path.split('/').pop() ?? 'datei')}`,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "sandbox; default-src 'none'",
          'Cache-Control': 'no-cache',
          'X-Version': versionOf(data),
        })
        return void res.end(data)
      }
      if (method === 'PUT') {
        const body = await readBody(req, MAX_PDF)
        const base = req.headers['x-base-version']
        if (base) {
          let now = ''
          try {
            now = versionOf(latex.readProjectFile(pid, path))
          } catch {
            /* fehlende Datei: darf neu angelegt werden */
          }
          if (now && now !== base) return json(res, 409, { error: t('Die Datei wurde inzwischen geändert', 'The file has been changed in the meantime') })
        }
        latex.writeProjectFile(pid, path, body)
        return json(res, 200, { ok: true, version: versionOf(body) })
      }
      if (method === 'DELETE') {
        latex.deleteProjectFile(pid, path)
        return json(res, 200, { ok: true })
      }
    }
    if (action === 'rename' && method === 'POST') {
      const b = (await readJson(req)) as { from: string; to: string }
      latex.renameProjectFile(pid, b.from, b.to)
      return json(res, 200, { ok: true })
    }
    if (action === 'compile' && method === 'POST') return json(res, 200, await latex.compile(pid, q('main') || 'main.tex'))
    if (action === 'pdf' && method === 'GET') {
      const p = latex.pdfPath(pid, q('main') || 'main.tex')
      if (!p) throw new HttpError(404, t('Noch kein PDF – bitte kompilieren', 'No PDF yet – please compile'))
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-cache', 'Content-Length': statSync(p).size })
      return void createReadStream(p).pipe(res)
    }
    if (action === 'forward' && method === 'GET') return json(res, 200, latex.syncForward(pid, q('file'), Number(q('line'))))
    if (action === 'inverse' && method === 'GET') return json(res, 200, latex.syncInverse(pid, Number(q('page')), Number(q('x')), Number(q('y'))))
  } catch (e) {
    if (e instanceof latex.LatexError) throw new HttpError(e.status, e.message)
    throw e
  }
  throw new HttpError(404, t('Unbekannte LaTeX-Aktion', 'Unknown LaTeX action'))
}

const mimeFor = (p: string) =>
  ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', pdf: 'application/pdf', gif: 'image/gif' })[p.split('.').pop()!.toLowerCase()] ??
  'application/octet-stream'

/* ---------------- MCP ---------------- */

async function mcp(req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'POST') return handleMcp(req, res, await readJson(req))
  if (req.method === 'GET' || req.method === 'DELETE') return handleMcp(req, res, undefined)
  json(res, 405, { error: t('Methode nicht erlaubt', 'Method not allowed') })
}

/* ---------------- Statische Dateien (Produktion) ---------------- */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

function serveStatic(res: ServerResponse, url: URL) {
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '')
  let file = join(DIST, rel)
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html')
  const ext = extname(file)
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Cache-Control': rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  createReadStream(file).pipe(res)
}

/* ---------------- Server ---------------- */

const vite = DEV
  ? await (await import('vite')).createServer({ server: { middlewareMode: true }, appType: 'spa' })
  : null

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  try {
    // Health-Check (Docker) enthält nur Zähler; alles andere nur über bekannte Hostnamen
    if (url.pathname === '/api/health' && req.method === 'GET') return await api(req, res, url)
    if (!hostAllowed(req)) return json(res, 403, { error: `${t('Unbekannter Host. Erlaubt', 'Unknown host. Allowed')}: ${[...ALLOWED_HOSTS].join(', ')} (ALLOWED_HOSTS)` })
    if (url.pathname === '/mcp') {
      if (!sameOrigin(req)) return json(res, 403, { error: t('Fremde Herkunft (Origin) abgelehnt', 'Foreign origin rejected') })
      return await mcp(req, res)
    }
    if (url.pathname.startsWith('/api/')) {
      if (WRITE.has(req.method ?? 'GET')) {
        if (!sameOrigin(req)) return json(res, 403, { error: 'Fremde Herkunft (Origin) abgelehnt' })
        if (!contentTypeOk(req)) return json(res, 415, { error: t('Content-Type application/json (bzw. application/octet-stream für Dateien) erforderlich', 'Content-Type application/json (or application/octet-stream for files) required') })
      }
      return await api(req, res, url)
    }
    if (vite) return vite.middlewares(req, res)
    serveStatic(res, url)
  } catch (e) {
    const status = e instanceof HttpError || e instanceof store.DataError || e instanceof gitsync.GitError || e instanceof store.ConflictError ? e.status : 500
    if (status === 500) console.error(e)
    const extra = e instanceof store.ConflictError ? { current: e.current, conflicts: e.conflicts } : {}
    if (!res.headersSent) json(res, status, { error: e instanceof Error ? e.message : String(e), ...extra })
    else res.end()
  }
}

createServer((req, res) => void handle(req, res)).listen(PORT, HOST, () => {
  console.log(`Paper Worker: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}  (${store.DATA_DIR})`)
  console.log(`MCP: http://localhost:${PORT}/mcp`)
})

if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !process.env.PAPER_WORKER_IN_DOCKER)
  console.warn(`⚠ HOST=${HOST}: ${t('Paper Worker hat keine Anmeldung und ist für einen einzelnen Rechner gedacht.', 'Paper Worker has no login and is meant for a single computer.')}`)

const saved = store.setting('lang') ?? process.env.APP_LANG
if (isLang(saved)) setLang(saved)

backups.scheduleBackups()
watchInbox()
startIngestSweeper()

const shutdown = () => {
  store.close()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
