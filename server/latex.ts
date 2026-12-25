import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, relative, resolve, sep } from 'node:path'
import { toBibFile } from '../src/cite.ts'
import { normalizePaper, type Paper } from '../src/model.ts'
import * as store from './store.ts'
import { forward, inverse, loadSynctex } from './synctex.ts'
import { t, texDirs } from '../src/lang.ts'

/**
 * LaTeX-Projekte: echte Dateien unter DATA_DIR/latex/<projektId>/, Build-Ausgabe getrennt unter
 * DATA_DIR/latex-build/<projektId>/. Kompiliert wird mit Tectonic (Docker) oder latexmk (lokales TeX).
 */
const ROOT = join(store.DATA_DIR, 'latex')
const BUILD = join(store.DATA_DIR, 'latex-build')
const CACHE = join(store.DATA_DIR, 'cache')
mkdirSync(ROOT, { recursive: true })
mkdirSync(BUILD, { recursive: true })

export const BIB_FILE = 'literatur.bib'
const TEXT_EXT = /\.(tex|bib|sty|cls|bst|txt|md|cfg|def|bbx|cbx|lbx|csv|dat)$/i

export class LatexError extends Error {
  status: number
  constructor(status: number, msg: string) {
    super(msg)
    this.status = status
  }
}

const projDir = (pid: string) => {
  if (!/^[\w-]+$/.test(pid)) throw new LatexError(400, t('Ungültige Projekt-ID', 'Invalid project ID'))
  return join(ROOT, pid)
}
const buildDir = (pid: string) => (projDir(pid), join(BUILD, pid)) // projDir prüft die ID

/** Pfad innerhalb des Projekts auflösen – verhindert "../"-Ausbrüche. */
export function safePath(pid: string, rel: string) {
  const base = projDir(pid)
  const clean = normalize(rel.replace(/\\/g, '/')).replace(/^(\.\.(\/|\\|$))+/, '').replace(/^[/\\]+/, '')
  const full = resolve(base, clean)
  if (!clean || (full !== base && !full.startsWith(base + sep))) throw new LatexError(400, t('Ungültiger Dateipfad', 'Invalid file path'))
  const parts = clean.split(/[/\\]/)
  if (parts.some((p) => p.startsWith('.'))) throw new LatexError(400, t('Versteckte Dateien sind nicht erlaubt', 'Hidden files are not allowed'))
  if (parts.some((p) => p.startsWith('-'))) throw new LatexError(400, t('Dateinamen dürfen nicht mit „-“ beginnen', 'File names must not start with "-"'))
  // Build-Konfigurationen könnten beliebigen Code ausführen (latexmkrc = Perl) → nie annehmen
  if (/^(latexmkrc|\.?latexmkrc|tectonic\.toml|texmf\.cnf)$/i.test(parts[parts.length - 1])) throw new LatexError(400, `${parts[parts.length - 1]} ${t('ist aus Sicherheitsgründen nicht erlaubt', 'is not allowed for security reasons')}`)
  return { full, rel: clean.split(sep).join('/') }
}

export interface FileEntry {
  path: string
  size: number
  text: boolean
  mtime: number
}

export function listFiles(pid: string): FileEntry[] {
  const base = projDir(pid)
  if (!existsSync(base)) return []
  const out: FileEntry[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.')) continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else out.push({ path: relative(base, full).split(sep).join('/'), size: st.size, text: TEXT_EXT.test(name), mtime: st.mtimeMs })
    }
  }
  walk(base)
  return out.sort((a, b) => (a.path === 'main.tex' ? -1 : b.path === 'main.tex' ? 1 : a.path.localeCompare(b.path)))
}

export const readProjectFile = (pid: string, rel: string) => {
  const { full } = safePath(pid, rel)
  if (!existsSync(full)) throw new LatexError(404, t('Datei nicht gefunden', 'File not found'))
  return readFileSync(full)
}

export function writeProjectFile(pid: string, rel: string, data: Buffer | string) {
  const { full, rel: clean } = safePath(pid, rel)
  if (clean === BIB_FILE) throw new LatexError(400, `${BIB_FILE} ${t('wird automatisch aus deiner Bibliothek erzeugt', 'is generated automatically from your library')}`)
  mkdirSync(dirname(full), { recursive: true })
  const tmp = full + '.tmp~'
  writeFileSync(tmp, data)
  renameSync(tmp, full)
  store.changes.emit('change', { tbl: 'latex', pid, at: Date.now() })
}

export function deleteProjectFile(pid: string, rel: string) {
  const { full } = safePath(pid, rel)
  rmSync(full, { force: true, recursive: true })
  store.changes.emit('change', { tbl: 'latex', pid, at: Date.now() })
}

export function renameProjectFile(pid: string, from: string, to: string) {
  const a = safePath(pid, from)
  const b = safePath(pid, to)
  if (existsSync(b.full)) throw new LatexError(409, t('Zieldatei existiert bereits', 'Target file already exists'))
  mkdirSync(dirname(b.full), { recursive: true })
  renameSync(a.full, b.full)
  store.changes.emit('change', { tbl: 'latex', pid, at: Date.now() })
}

/** Alle LaTeX-Dateien eines Projekts samt Build-Ausgabe entfernen. */
export function deleteProject(pid: string) {
  for (const dir of [projDir(pid), buildDir(pid)]) rmSync(dir, { force: true, recursive: true })
  store.changes.emit('change', { tbl: 'latex', pid, at: Date.now() })
}

/** Neues Projekt aus Vorlage in der gewählten Sprache (natbib + csquotes, Kapitel als eigene Dateien). */
export function initProject(pid: string, title: string, author = '') {
  const base = projDir(pid)
  if (existsSync(join(base, 'main.tex'))) return
  const { chapters, figures } = texDirs()
  const first = t('01-einleitung', '01-introduction')
  mkdirSync(join(base, chapters), { recursive: true })
  mkdirSync(join(base, figures), { recursive: true })
  const esc = (s: string) => s.replace(/([&%$#_{}])/g, '\\$1')
  writeFileSync(
    join(base, 'main.tex'),
    `\\documentclass[11pt,a4paper]{article}
\\usepackage[T1]{fontenc}
\\usepackage[${t('ngerman', 'english')}]{babel}
\\usepackage{lmodern}
\\usepackage{csquotes}
\\usepackage{graphicx}
\\usepackage{booktabs}
\\usepackage[authoryear,round]{natbib}
\\usepackage[hidelinks]{hyperref}

\\title{${esc(title)}}
\\author{${esc(author)}}
\\date{\\today}

\\begin{document}
\\maketitle

\\begin{abstract}
${t('Kurzfassung des Surveys.', 'Abstract of the survey.')}
\\end{abstract}

\\input{${chapters}/${first}}

\\bibliographystyle{plainnat}
\\bibliography{literatur}
\\end{document}
`,
  )
  writeFileSync(
    join(base, chapters, first + '.tex'),
    t(
      `\\section{Einleitung}
\\label{sec:einleitung}

Hier beginnt dein Text. Zitieren mit \\verb|\\citep{schluessel}| – tippe \\verb|\\cite| und wähle aus deiner Bibliothek.
`,
      `\\section{Introduction}
\\label{sec:introduction}

Your text starts here. Cite with \\verb|\\citep{key}| -- type \\verb|\\cite| and pick from your library.
`,
    ),
  )
  store.changes.emit('change', { tbl: 'latex', pid, at: Date.now() })
}

/** literatur.bib aus der gesamten Bibliothek erzeugen – \cite funktioniert für jedes Paper. */
function writeBib(pid: string) {
  const papers = store.all('papers').map((p) => normalizePaper(p as unknown as Paper))
  const file = join(projDir(pid), BIB_FILE)
  const content = `% ${t('Automatisch aus der Paper-Worker-Bibliothek erzeugt – Änderungen hier werden überschrieben.', 'Generated from the Paper Worker library – changes here are overwritten.')}\n\n${toBibFile(papers)}\n`
  // nur bei Änderung schreiben – sonst stößt latexmk unnötig BibTeX an
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content)
}

/* ---------------- Kompilieren ---------------- */

let engineCache: { engine: 'tectonic' | 'latexmk' | null; bin: string } | null = null
export function engine() {
  if (engineCache) return engineCache
  const has = (bin: string) => spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0
  const tec = process.env.TECTONIC_BIN || 'tectonic'
  if (has(tec)) engineCache = { engine: 'tectonic', bin: tec }
  else if (has('latexmk')) engineCache = { engine: 'latexmk', bin: 'latexmk' }
  else engineCache = { engine: null, bin: '' }
  return engineCache
}

export interface CompileIssue {
  file: string
  line: number
  message: string
  level: 'error' | 'warning'
}

/** Fehler/Warnungen aus Tectonic- bzw. pdflatex-Ausgabe (mit -file-line-error) auslesen. */
export function parseLog(log: string, pid: string): CompileIssue[] {
  const base = projDir(pid)
  const rel = (f: string) => relative(base, resolve(base, f)).split(sep).join('/')
  const out: CompileIssue[] = []
  const seen = new Set<string>()
  const add = (i: CompileIssue) => {
    const k = `${i.file}:${i.line}:${i.message}`
    if (!seen.has(k)) {
      seen.add(k)
      out.push(i)
    }
  }
  const lines = log.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    // Tectonic: "error: kapitel/01.tex:12: Undefined control sequence"
    let m = /^(error|warning): ([^:\s][^:]*\.(?:tex|sty|cls|bib)):(\d+): (.*)$/.exec(l)
    if (m) {
      add({ level: m[1] as 'error' | 'warning', file: rel(m[2]), line: Number(m[3]), message: m[4].trim() })
      continue
    }
    // pdflatex -file-line-error: "./kapitel/01.tex:12: Undefined control sequence."
    m = /^(\.?\/?[^:\s][^:]*\.tex):(\d+): (.*)$/.exec(l)
    if (m) {
      add({ level: 'error', file: rel(m[1]), line: Number(m[2]), message: (m[3] + ' ' + (lines[i + 1]?.startsWith('l.') ? '' : (lines[i + 1] ?? ''))).trim() })
      continue
    }
    // Warnungen mit Zeilenangabe: "LaTeX Warning: Citation `x' on page 1 undefined on input line 12."
    m = /(?:LaTeX|Package \w+) Warning: (.*?) on input line (\d+)\./.exec(l)
    if (m) add({ level: 'warning', file: '', line: Number(m[2]), message: m[1] })
    if (/^error: /.test(l) && !/\.tex:\d+:/.test(l)) add({ level: 'error', file: '', line: 0, message: l.slice(7) })
    if (/^! /.test(l) && !lines[i - 1]?.match(/\.tex:\d+:/)) add({ level: 'error', file: '', line: 0, message: l.slice(2) })
  }
  return out.slice(0, 200)
}

const running = new Map<string, Promise<CompileResult>>()

export interface CompileResult {
  ok: boolean
  engine: string
  ms: number
  issues: CompileIssue[]
  log: string
  hasPdf: boolean
}

export function compile(pid: string, main = 'main.tex'): Promise<CompileResult> {
  const prev = running.get(pid)
  if (prev) return prev // gleichzeitige Anfragen teilen sich einen Lauf
  const p = doCompile(pid, main).finally(() => running.delete(pid))
  running.set(pid, p)
  return p
}

async function doCompile(pid: string, main: string): Promise<CompileResult> {
  const src = projDir(pid)
  const out = buildDir(pid)
  const { rel } = safePath(pid, main)
  if (!existsSync(join(src, rel))) throw new LatexError(404, `${rel} ${t('nicht gefunden', 'not found')}`)
  mkdirSync(out, { recursive: true })
  mkdirSync(CACHE, { recursive: true })
  writeBib(pid)
  const eng = engine()
  if (!eng.engine)
    return { ok: false, engine: t('keine', 'none'), ms: 0, hasPdf: false, log: '', issues: [{ level: 'error', file: '', line: 0, message: t('Keine LaTeX-Engine gefunden. Im Docker-Image ist Tectonic enthalten; lokal: brew install tectonic (oder MacTeX/TeX Live).', 'No LaTeX engine found. The Docker image includes Tectonic; locally: brew install tectonic (or MacTeX/TeX Live).') }] }
  const args =
    eng.engine === 'tectonic'
      ? ['-X', 'compile', rel, '--outdir', out, '--synctex', '--keep-logs', '--untrusted']
      : // -norc: keine latexmkrc lesen (weder im Projekt noch global) – sonst wäre Perl-Code ausführbar
        ['-norc', '-pdf', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', '-no-shell-escape', `-outdir=${out}`, rel] // rel kann nicht mit „-“ beginnen (safePath)
  const t0 = Date.now()
  const log = await new Promise<string>((ok) => {
    const child = spawn(eng.bin, args, {
      cwd: src,
      env: {
        ...process.env,
        TECTONIC_CACHE_DIR: join(CACHE, 'tectonic'),
        XDG_CACHE_HOME: CACHE,
        BIBINPUTS: src + ':', // latexmk/bibtex finden literatur.bib im Projektordner
        openout_any: 'p', // TeX darf nur im Arbeitsordner schreiben …
        openin_any: 'p', // … und nichts außerhalb lesen (z.B. /etc/passwd per \\input)
        shell_escape: 'f', // \\write18 komplett aus
      },
    })
    let buf = ''
    child.stdout.on('data', (d) => (buf += d))
    child.stderr.on('data', (d) => (buf += d))
    const kill = setTimeout(() => {
      buf += '\nerror: Abbruch nach 180 s (Endlosschleife?)'
      child.kill('SIGKILL')
    }, 180_000)
    child.on('close', () => {
      clearTimeout(kill)
      ok(buf)
    })
    child.on('error', (e) => ok(buf + '\nerror: ' + e.message))
  })
  const pdfName = rel.replace(/\.tex$/, '.pdf')
  const pdf = join(out, pdfName)
  // vollständiges .log (pdflatex) zusätzlich auswerten
  const fullLog = existsSync(join(out, rel.replace(/\.tex$/, '.log'))) ? readFileSync(join(out, rel.replace(/\.tex$/, '.log')), 'utf8') : ''
  const issues = parseLog(log + '\n' + (eng.engine === 'latexmk' ? fullLog : ''), pid)
  const hasPdf = existsSync(pdf) // latexmk baut nicht neu, wenn nichts geändert wurde – das vorhandene PDF ist dann aktuell
  store.changes.emit('change', { tbl: 'latex-build', pid, at: Date.now() })
  return { ok: hasPdf && !issues.some((i) => i.level === 'error'), engine: eng.engine, ms: Date.now() - t0, issues, log: log.slice(-20000), hasPdf }
}

/** Ausgabedatei zu einer .tex-Hauptdatei – nur innerhalb des Build-Ordners (kein ../-Ausbruch). */
function buildFile(pid: string, main: string, ext: string) {
  const { rel } = safePath(pid, main)
  if (!rel.endsWith('.tex')) throw new LatexError(400, t('Hauptdatei muss auf .tex enden', 'Main file must end in .tex'))
  const dir = buildDir(pid)
  const file = resolve(dir, rel.replace(/\.tex$/, ext))
  if (!file.startsWith(dir + sep)) throw new LatexError(400, t('Ungültiger Pfad', 'Invalid path'))
  return file
}

export function pdfPath(pid: string, main = 'main.tex') {
  const p = buildFile(pid, main, '.pdf')
  return existsSync(p) ? p : null
}

function syncFile(pid: string, main = 'main.tex') {
  const f = buildFile(pid, main, '.synctex.gz')
  if (!existsSync(f)) throw new LatexError(404, t('Noch keine SyncTeX-Daten – bitte zuerst kompilieren', 'No SyncTeX data yet – please compile first'))
  return loadSynctex(f, projDir(pid), statSync(f).mtimeMs)
}

export const syncForward = (pid: string, file: string, line: number) => forward(syncFile(pid), file, line)
export const syncInverse = (pid: string, page: number, x: number, y: number) => inverse(syncFile(pid), page, x, y)

export const hasProject = (pid: string) => existsSync(join(projDir(pid), 'main.tex'))
export const projectRoot = projDir
