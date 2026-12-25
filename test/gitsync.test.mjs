// Git-Abgleich gegen ein lokales Repository: hin, zurück, Konflikt, private Notizen. Aufruf: npm test
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const APP = 'http://localhost:5332'
const tmp = mkdtempSync(join(tmpdir(), 'pw-git-'))
const data = join(tmp, 'data')
const remote = join(tmp, 'remote.git')
const work = join(tmp, 'kollegin') // Klon einer Kollegin, die direkt im Repo arbeitet
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=K', '-c', 'user.email=k@x.test', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

let server
before(async () => {
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  server = spawn('node', ['server/index.ts'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: '5332', APP_LANG: 'de', DATA_DIR: data, INBOX_DIR: join(tmp, 'inbox'), GIT_ALLOW_FILE: '1', NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${APP}/api/health`).then((r) => r.ok, () => false)) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Server startet nicht')
})
after(() => {
  server?.kill()
  rmSync(tmp, { recursive: true, force: true })
})

const call = async (method, path, body, type = 'application/json') => {
  const r = await fetch(APP + path, { method, headers: { 'Content-Type': type }, body: body === undefined ? undefined : type === 'application/json' ? JSON.stringify(body) : body })
  const text = await r.text()
  try {
    return { status: r.status, body: JSON.parse(text) }
  } catch {
    return { status: r.status, body: text }
  }
}
const putTex = (path, text) => call('PUT', `/api/latex/p1/file?path=${encodeURIComponent(path)}`, text, 'application/octet-stream')
const getTex = async (path) => (await call('GET', `/api/latex/p1/file?path=${encodeURIComponent(path)}`)).body
const sync = () => call('POST', '/api/repo/p1/sync', {}) // wie die App: leerer JSON-Körper

test('Projekt verbinden und erstmals übertragen', async () => {
  const now = Date.now()
  await call('PUT', '/api/projects/p1', { id: 'p1', name: 'Survey', description: '', deadline: '', notebook: 'Erste Gedanken', createdAt: now, updatedAt: now })
  await call('PUT', '/api/papers/a1', { id: 'a1', title: 'Über Agenten', authors: 'Ada Lovelace', year: '2025', tags: [], fileName: 'a.pdf', projectId: 'p1', status: 'neu', lastPage: 1, pageCount: 1, createdAt: now, updatedAt: now })
  await call('PUT', '/api/annotations/n1', { id: 'n1', paperId: 'a1', page: 1, type: 'note', color: 'yellow', comment: 'OeffentlicheNotiz', pos: { x: 0.1, y: 0.1 }, createdAt: now, updatedAt: now })
  await call('PUT', '/api/annotations/n2', { id: 'n2', paperId: 'a1', page: 1, type: 'note', color: 'yellow', comment: 'GeheimeNotiz', private: true, pos: { x: 0.2, y: 0.2 }, createdAt: now, updatedAt: now })
  assert.equal((await call('POST', '/api/latex/p1/init', { title: 'Survey' })).status, 200)

  assert.equal((await call('PUT', '/api/repo/p1', { url: 'http://intern.example/x.git' })).status, 400, 'nur HTTPS')
  assert.equal((await call('PUT', '/api/repo/p1', { url: 'https://127.0.0.1/x.git' })).status, 400, 'keine internen Ziele')
  const cfg = await call('PUT', '/api/repo/p1', { url: 'file://' + remote, branch: 'main', token: 'geheim-123' })
  assert.equal(cfg.status, 200)
  assert.equal(JSON.stringify(cfg.body).includes('geheim-123'), false, 'Token geht nie zurück an den Browser')

  const r = await sync()
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.pushed, true)
  sh(tmp, 'clone', '-q', remote, work)
  assert.ok(existsSync(join(work, 'latex', 'main.tex')))
  assert.match(readFileSync(join(work, 'notizbuch.md'), 'utf8'), /Erste Gedanken/)
  assert.match(readFileSync(join(work, 'literatur.bib'), 'utf8'), /Lovelace/)
  const paperMd = readFileSync(join(work, 'papers', readdirSync(join(work, 'papers'))[0]), 'utf8')
  assert.match(paperMd, /OeffentlicheNotiz/)
  assert.doesNotMatch(paperMd, /GeheimeNotiz/, 'private Notizen bleiben privat')
})

test('Änderung im Repo kommt in die App, Änderung in der App ins Repo', async () => {
  writeFileSync(join(work, 'latex', 'kapitel', 'neu.tex'), '\\section{Von der Kollegin}\n')
  sh(work, 'add', '-A')
  sh(work, 'commit', '-q', '-m', 'Kapitel')
  sh(work, 'push', '-q')
  await putTex('main.tex', (await getTex('main.tex')) + '\n% aus der App\n')

  const r = await sync()
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.pulled, 1)
  assert.match(await getTex('kapitel/neu.tex'), /Von der Kollegin/)
  sh(work, 'pull', '-q')
  assert.match(readFileSync(join(work, 'latex', 'main.tex'), 'utf8'), /aus der App/)
})

test('Beide ändern dieselbe Datei: nichts geht verloren', async () => {
  writeFileSync(join(work, 'latex', 'kapitel', 'neu.tex'), '\\section{Repo-Fassung}\n')
  sh(work, 'commit', '-q', '-am', 'Repo')
  sh(work, 'push', '-q')
  await putTex('kapitel/neu.tex', '\\section{App-Fassung}\n')

  const r = await sync()
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.conflicts, 1)
  assert.match(await getTex('kapitel/neu.tex'), /App-Fassung/)
  assert.match(await getTex('kapitel/neu.git-conflict.tex'), /Repo-Fassung/)
  sh(work, 'pull', '-q')
  assert.match(readFileSync(join(work, 'latex', 'kapitel', 'neu.tex'), 'utf8'), /App-Fassung/)
})

test('Ohne Änderung kein neuer Commit; gelöschte Datei im Repo verschwindet auch in der App', async () => {
  const before = sh(work, 'rev-parse', 'HEAD').trim()
  assert.equal((await sync()).body.pushed, false)
  sh(work, 'fetch', '-q')
  assert.equal(sh(work, 'rev-parse', 'origin/main').trim(), before)

  sh(work, 'rm', '-q', 'latex/kapitel/neu.git-conflict.tex')
  sh(work, 'commit', '-q', '-m', 'aufräumen')
  sh(work, 'push', '-q')
  assert.equal((await sync()).status, 200)
  assert.equal((await call('GET', '/api/latex/p1/file?path=kapitel%2Fneu.git-conflict.tex')).status, 404)
})

test('Symlinks im Repo zeigen nie aus dem Arbeitsordner hinaus', async () => {
  execFileSync('ln', ['-s', '/etc/passwd', join(work, 'latex', 'boese.tex')])
  sh(work, 'add', '-A')
  sh(work, 'commit', '-q', '-m', 'symlink')
  sh(work, 'push', '-q')
  assert.equal((await sync()).status, 200)
  const r = await call('GET', '/api/latex/p1/file?path=boese.tex')
  assert.doesNotMatch(String(r.body), /root:/, 'Inhalt von /etc/passwd darf nie in die App gelangen')
})
