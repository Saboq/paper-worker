import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { paperToMarkdown, projectMarkdown } from '../src/mdexport.ts'
import { normalizePaper, type Annotation, type Paper, type PaperLink, type Project } from '../src/model.ts'
import { quoted, toBibFile } from '../src/cite.ts'
import * as latex from './latex.ts'
import { privateIp } from './net.ts'
import * as store from './store.ts'
import { t } from '../src/lang.ts'

/**
 * Abgleich eines Projekts mit einem Git-Repository (GitHub, GitLab, Gitea, Codeberg … – alles mit HTTPS).
 *
 * Ins Repo:        latex/ · literatur.bib · projekt.md · notizbuch.md · papers/<Paper>.md (ohne private Notizen)
 * Zurück in die App: nur latex/ – der Rest wird jedes Mal neu erzeugt.
 * Haben beide Seiten dieselbe LaTeX-Datei geändert, bleibt die App-Fassung und die Repo-Fassung
 * kommt als „<name>.git-conflict.<endung>“ daneben. Nichts geht verloren.
 */
const ROOT = join(store.DATA_DIR, 'git')
const ALLOW_FILE = process.env.GIT_ALLOW_FILE === '1' // nur für Tests: lokale Repositories
const MAX_FILE = 20 * 1024 * 1024

export interface RepoConfig {
  url: string
  branch: string
  folder: string
  token: string
  /** LaTeX-Dateien beim letzten Abgleich: Pfad → Hash. So erkennt der nächste Abgleich, wer was geändert hat. */
  base: Record<string, string>
  lastSync?: number
  lastCommit?: string
  lastResult?: string
  lastError?: string
}
/** Was der Browser sehen darf – ohne Token. */
export const publicConfig = (c: RepoConfig) => ({ url: c.url, branch: c.branch, folder: c.folder, hasToken: !!c.token, lastSync: c.lastSync, lastCommit: c.lastCommit, lastResult: c.lastResult, lastError: c.lastError })

export class GitError extends Error {
  status = 400
}

export function checkUrl(raw: string) {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new GitError(t('Bitte die HTTPS-Adresse des Repositorys angeben, z. B. https://github.com/name/repo.git', 'Please enter the HTTPS address of the repository, e.g. https://github.com/name/repo.git'))
  }
  if (u.protocol === 'file:' && ALLOW_FILE) return u.href
  if (u.protocol !== 'https:') throw new GitError(t('Nur HTTPS-Adressen werden unterstützt', 'Only HTTPS addresses are supported'))
  if (u.username || u.password) throw new GitError(t('Zugangsdaten gehören ins Token-Feld, nicht in die Adresse', 'Credentials belong in the token field, not in the address'))
  // Keine internen Ziele – der Server soll nicht als Sprungbrett ins eigene Netz dienen
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (/^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|::1?|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:|fe80:)/.test(h) || !h.includes('.'))
    throw new GitError(t('Diese Adresse ist nicht erreichbar oder nicht erlaubt', 'This address cannot be reached or is not allowed'))
  return u.href
}

/**
 * Löst den Host auf und lehnt interne Ziele ab. Die geprüfte Adresse wird für git festgenagelt
 * (http.curloptResolve), damit ein zweiter DNS-Abruf nicht doch woanders hinführt.
 */
async function pinHost(url: string): Promise<[string, string][]> {
  const u = new URL(url)
  if (u.protocol === 'file:') return []
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const addrs = await lookup(host, { all: true }).catch(() => {
    throw new GitError(t('Der Git-Server ist nicht erreichbar (Name unbekannt).', 'The Git server cannot be reached (unknown name).'))
  })
  if (!addrs.length || addrs.some((a) => privateIp(a.address))) throw new GitError(t('Diese Adresse ist nicht erreichbar oder nicht erlaubt', 'This address cannot be reached or is not allowed'))
  const ip = addrs[0].family === 6 ? `[${addrs[0].address}]` : addrs[0].address
  return [['http.curloptResolve', `${host}:${u.port || 443}:${ip}`]]
}

function git(cwd: string, args: string[], token = '', extra: [string, string][] = []): Promise<string> {
  const config: [string, string][] = [
    ['core.hooksPath', '/dev/null'],
    ['credential.helper', ''],
    ['protocol.allow', 'never'],
    ['protocol.https.allow', 'always'],
    ['http.followRedirects', 'false'],
    // Symlinks aus dem Repo als normale Dateien auschecken – sonst könnten sie aus dem Arbeitsordner hinauszeigen
    ['core.symlinks', 'false'],
    ...extra,
    ...(ALLOW_FILE ? ([['protocol.file.allow', 'always']] as [string, string][]) : []),
    // Token nie in der Kommandozeile (sichtbar in Prozesslisten), sondern über die Umgebung
    ...(token ? ([['http.extraHeader', `Authorization: Basic ${Buffer.from(`paper-worker:${token}`).toString('base64')}`]] as [string, string][]) : []),
  ]
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: '/tmp', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: String(config.length) }
  config.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k
    env[`GIT_CONFIG_VALUE_${i}`] = v
  })
  return new Promise((resolve, reject) =>
    execFile('git', args, { cwd, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout)
      const msg = `${stderr || err.message}`.replaceAll(token || '\0', '***').trim()
      reject(Object.assign(new Error(msg), { stderr: msg }))
    }),
  )
}

const hash = (b: Buffer) => createHash('sha1').update(b).digest('hex')
const slug = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 70) || 'paper'

function walk(base: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  if (!existsSync(base)) return out
  const go = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.')) continue
      const full = join(dir, name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) go(full)
      else if (st.isFile() && st.size <= MAX_FILE) out.set(relative(base, full).split(sep).join('/'), readFileSync(full))
    }
  }
  go(base)
  return out
}

const conflictName = (path: string) => (/\.[^./]+$/.test(path) ? path.replace(/(\.[^./]+)$/, '.git-conflict$1') : path + '.git-conflict')

const running = new Map<string, Promise<unknown>>()

/** Abgleich: erst Änderungen aus dem Repo holen (nur LaTeX), dann alles hinüberschreiben und pushen. */
export function sync(projectId: string) {
  const busy = running.get(projectId)
  if (busy) return busy as ReturnType<typeof run>
  const p = run(projectId).finally(() => running.delete(projectId))
  running.set(projectId, p)
  return p
}

async function run(projectId: string) {
  const cfg = store.repoConfig<RepoConfig>(projectId)
  if (!cfg) throw new GitError(t('Dieses Projekt ist mit keinem Repository verbunden', 'This project is not connected to a repository'))
  const project = store.get('projects', projectId) as unknown as Project | undefined
  if (!project) throw new GitError(t('Projekt nicht gefunden', 'Project not found'))
  const dir = join(ROOT, projectId.replace(/[^\w-]/g, ''))
  const sub = (p: string) => (cfg.folder ? `${cfg.folder}/${p}` : p)
  const save = (patch: Partial<RepoConfig>) => store.setRepoConfig(projectId, { ...cfg, ...patch })

  try {
    checkUrl(cfg.url)
    const pin = await pinHost(cfg.url) // bei jedem Abgleich neu prüfen
    // ---- 1) Stand des Repos holen ----
    if (!existsSync(join(dir, '.git'))) {
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      await git(dir, ['init', '-q'])
    }
    let empty = false
    try {
      await git(dir, ['fetch', '-q', '--depth', '20', cfg.url, `refs/heads/${cfg.branch}`], cfg.token, pin)
    } catch (e) {
      const msg = (e as Error).message
      if (!/couldn't find remote ref|could not find remote ref|not found in upstream/i.test(msg)) throw e
      empty = true // Repo oder Branch ist noch leer
    }
    if (empty) {
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      await git(dir, ['init', '-q', '-b', cfg.branch])
    } else {
      await git(dir, ['checkout', '-q', '-f', '-B', cfg.branch, 'FETCH_HEAD'])
      await git(dir, ['clean', '-q', '-fdx'])
    }

    // ---- 2) LaTeX aus dem Repo übernehmen, wo nur das Repo etwas geändert hat ----
    const repoTex = walk(join(dir, sub('latex')))
    repoTex.delete(latex.BIB_FILE)
    const appTex = new Map<string, Buffer>()
    for (const f of latex.listFiles(projectId)) if (f.path !== latex.BIB_FILE && f.size <= MAX_FILE) appTex.set(f.path, latex.readProjectFile(projectId, f.path))
    let pulled = 0
    let conflicts = 0
    const skipped: string[] = []
    for (const path of new Set([...repoTex.keys(), ...appTex.keys()])) {
      const r = repoTex.get(path)
      const a = appTex.get(path)
      const rh = r && hash(r)
      const ah = a && hash(a)
      const bh = cfg.base[path]
      if (rh === ah || rh === bh) continue // gleich – oder nur die App hat geändert (geht gleich ins Repo)
      try {
        if (ah === bh) {
          // nur das Repo hat geändert
          if (r) latex.writeProjectFile(projectId, path, r)
          else latex.deleteProjectFile(projectId, path)
          pulled++
        } else if (r) {
          latex.writeProjectFile(projectId, conflictName(path), r)
          conflicts++
        }
      } catch (e) {
        skipped.push(`${path} (${(e as Error).message})`)
      }
    }

    // ---- 3) Alles aus der App hineinschreiben ----
    const out = join(dir, cfg.folder)
    // Kein Teil des Zielpfads darf ein Symlink sein (zusätzlich zu core.symlinks=false)
    for (let p = out; p.length > dir.length; p = dirname(p)) if (existsSync(p) && lstatSync(p).isSymbolicLink()) throw new GitError(t('Der Ordner im Repo ist ein Symlink – das ist nicht erlaubt', 'The folder in the repo is a symlink – that is not allowed'))
    for (const p of ['latex', 'papers']) rmSync(join(out, p), { recursive: true, force: true })
    const base: Record<string, string> = {}
    for (const f of latex.listFiles(projectId)) {
      if (f.size > MAX_FILE) continue
      const data = latex.readProjectFile(projectId, f.path)
      const target = join(out, 'latex', f.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, data)
      if (f.path !== latex.BIB_FILE) base[f.path] = hash(data)
    }
    const papers = (store.all('papers') as unknown as Paper[]).filter((p) => p.projectId === projectId).map((p) => normalizePaper(p))
    const ids = new Set(papers.map((p) => p.id))
    // Als privat markierte Notizen verlassen den Rechner nie
    const annos = (store.all('annotations') as unknown as Annotation[]).filter((a) => ids.has(a.paperId) && !a.private)
    const annosOf = (id: string) => annos.filter((a) => a.paperId === id)
    mkdirSync(join(out, 'papers'), { recursive: true })
    const used = new Set<string>()
    for (const p of papers) {
      let name = `${p.year ? p.year + '-' : ''}${slug(p.title)}`
      while (used.has(name)) name += '-' + p.id.slice(0, 4)
      used.add(name)
      writeFileSync(join(out, 'papers', name + '.md'), paperToMarkdown(p, annosOf(p.id)))
    }
    // Dateinamen in der gewählten Sprache; die Fassung in der anderen Sprache verschwindet
    for (const old of [t('project.md', 'projekt.md'), t('notebook.md', 'notizbuch.md')]) rmSync(join(out, old), { force: true })
    writeFileSync(join(out, t('projekt.md', 'project.md')), projectMarkdown(project, papers, annosOf, store.all('links') as unknown as PaperLink[]))
    writeFileSync(join(out, t('notizbuch.md', 'notebook.md')), `# ${t('Notizbuch', 'Notebook')} – ${project.name}\n\n${project.notebook ?? ''}\n`)
    writeFileSync(join(out, 'literatur.bib'), toBibFile(papers) + '\n')

    // ---- 4) Commit und Push ----
    const tracked = await git(dir, ['ls-files', '--', ...['projekt.md', 'project.md', 'notizbuch.md', 'notebook.md'].map(sub)])
    const paths = ['latex', 'papers', 'projekt.md', 'project.md', 'notizbuch.md', 'notebook.md', 'literatur.bib'].map(sub).filter((p) => existsSync(join(dir, p)) || tracked.split('\n').includes(p))
    await git(dir, ['add', '-A', '--', ...paths])
    const changed = (await git(dir, ['status', '--porcelain', '--', ...paths])).trim().length > 0
    let commit = cfg.lastCommit
    if (changed || empty) {
      await git(dir, ['-c', `user.name=Paper Worker`, '-c', 'user.email=paper-worker@users.noreply.invalid', 'commit', '-q', '--allow-empty', '-m', `Paper Worker: ${t('Abgleich', 'Sync')} ${quoted(project.name)}`])
      try {
        await git(dir, ['push', '-q', cfg.url, `HEAD:refs/heads/${cfg.branch}`], cfg.token, pin)
      } catch (e) {
        if (/rejected|non-fast-forward|fetch first/i.test((e as Error).message)) throw new GitError(t('Im Repository hat sich gerade etwas geändert. Bitte einfach noch einmal abgleichen.', 'Something just changed in the repository. Please simply sync again.'))
        throw e
      }
      commit = (await git(dir, ['rev-parse', '--short', 'HEAD'])).trim()
    }
    const parts = [
      changed ? `${t('Ins Repo übertragen', 'Pushed to the repo')} (${papers.length} ${papers.length === 1 ? 'Paper' : 'Papers'}, ${Object.keys(base).length} ${t('LaTeX-Dateien', 'LaTeX files')})` : t('Im Repo war schon alles aktuell', 'The repo was already up to date'),
      pulled ? `${pulled} ${t('LaTeX-Datei(en) aus dem Repo übernommen', 'LaTeX file(s) taken from the repo')}` : '',
      conflicts ? `${conflicts} ${t('Konflikt(e): Repo-Fassung liegt als „.git-conflict“ daneben', 'conflict(s): the repo version is saved next to it as ".git-conflict"')}` : '',
      skipped.length ? `${t('Übersprungen', 'Skipped')}: ${skipped.join(', ')}` : '',
    ].filter(Boolean)
    const result = { pulled, conflicts, pushed: changed, commit, message: parts.join(' · ') }
    save({ base, lastSync: Date.now(), lastCommit: commit, lastResult: result.message, lastError: undefined })
    return result
  } catch (e) {
    const msg = explain((e as Error).message)
    save({ lastError: msg, lastSync: Date.now() })
    throw Object.assign(new GitError(msg), { status: 502 })
  }
}

/** Typische Git-Fehler in Worten, die weiterhelfen. */
function explain(msg: string) {
  if (/Authentication failed|401|403|could not read Username|terminal prompts disabled|access denied|denied to/i.test(msg))
    return t('Zugriff verweigert. Prüfe das Token: Es braucht Schreibrecht auf dieses Repository (GitHub: „Contents: Read and write“, GitLab: „write_repository“).', 'Access denied. Check the token: it needs write access to this repository (GitHub: "Contents: Read and write", GitLab: "write_repository").')
  if (/not found|404|does not exist/i.test(msg)) return t('Repository nicht gefunden. Stimmt die Adresse – und darf das Token es sehen?', 'Repository not found. Is the address right – and may the token see it?')
  if (/Could not resolve host|timed out|unable to access/i.test(msg)) return t('Der Git-Server ist nicht erreichbar.', 'The Git server cannot be reached.')
  return msg.split('\n').slice(-3).join(' ').slice(0, 400)
}

/** Einstellungen speichern . Ein leeres Token behält das bisherige. */
export async function configure(projectId: string, input: { url?: unknown; branch?: unknown; folder?: unknown; token?: unknown }) {
  const old = store.repoConfig<RepoConfig>(projectId)
  const url = checkUrl(String(input.url ?? ''))
  await pinHost(url)
  const branch = String(input.branch ?? '').trim() || 'main'
  if (!/^[\w./-]+$/.test(branch) || branch.includes('..') || branch.startsWith('-')) throw new GitError(t('Ungültiger Branch-Name', 'Invalid branch name'))
  const folder = String(input.folder ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
  if (folder && (!/^[\w./ -]+$/.test(folder) || folder.split('/').some((p) => p === '..' || p.startsWith('.')))) throw new GitError(t('Ungültiger Ordner', 'Invalid folder'))
  // Altes Token nur behalten, wenn der Server derselbe bleibt – sonst ginge es an eine fremde Adresse
  const sameHost = old && new URL(old.url).host === new URL(url).host
  const token = String(input.token ?? '').trim() || (sameHost ? old.token : '')
  const same = old && old.url === url && old.branch === branch && old.folder === folder
  const cfg: RepoConfig = { ...(same ? old : {}), url, branch, folder, token, base: same ? old.base : {} }
  store.setRepoConfig(projectId, cfg)
  if (!same) rmSync(join(ROOT, projectId.replace(/[^\w-]/g, '')), { recursive: true, force: true })
  return publicConfig(cfg)
}

export function disconnect(projectId: string) {
  store.setRepoConfig(projectId, null)
  rmSync(join(ROOT, projectId.replace(/[^\w-]/g, '')), { recursive: true, force: true })
}

export function status(projectId: string) {
  const c = store.repoConfig<RepoConfig>(projectId)
  return c ? publicConfig(c) : null
}
