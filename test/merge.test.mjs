// Gleichzeitig schreiben: Was App und Agent (oder zwei Tabs) an verschiedenen Stellen ändern, bleibt beides erhalten;
// dieselbe Stelle verschieden geändert wird nie still überschrieben. Aufruf: npm test
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeText, mergeValue, resolveValue } from '../src/merge.ts'
import { setLang } from '../src/lang.ts'

setLang('de')

test('Text: verschiedene Stellen werden zusammengeführt', () => {
  const base = '# A\na\n# B\nb\n# C\nc'
  assert.deepEqual(mergeText(base, base.replace('a', 'a mein'), base.replace('c', 'c team')), { ok: true, text: '# A\na mein\n# B\nb\n# C\nc team' })
  assert.deepEqual(mergeText('x', 'x\nmein', 'x\nteam'), { ok: true, text: 'x\nmein\nteam' }, 'beide hängen an: beides bleibt')
  const r = mergeText(base, base.replace('b', 'b mein'), base.replace('b', 'b team'))
  assert.equal(r.ok, false)
  assert.match(r.text, /<<<<<<< Deine Fassung\nb mein\n=======\nb team\n>>>>>>> Andere Fassung/)
})

test('Steckbrief: Feld für Feld', () => {
  const base = { question: 'q', method: 'm' }
  assert.deepEqual(mergeValue(base, { ...base, question: 'q mein' }, { ...base, method: 'm team' }, 'brief'), { value: { question: 'q mein', method: 'm team' }, conflicts: [] })
  const c = mergeValue(base, { ...base, method: 'm mein' }, { ...base, method: 'm team' }, 'brief')
  assert.deepEqual(c.conflicts, ['brief.method'])
  assert.deepEqual(mergeValue({ q: '' }, { q: 'neu' }, undefined, 'brief'), { value: { q: 'neu' }, conflicts: [] }, 'fehlt auf dem Server = nie gesetzt')
  assert.deepEqual(mergeValue({ q: '', w: '' }, { q: 'neu', w: '' }, { w: 'team' }, 'brief').value, { q: 'neu', w: 'team' })
  assert.equal(resolveValue('brief', base, { ...base, method: 'm mein' }, { ...base, method: 'm team', question: 'q team' }, 'mine').method, 'm mein')
  assert.equal(resolveValue('brief', base, { ...base, method: 'm mein' }, { ...base, method: 'm team', question: 'q team' }, 'mine').question, 'q team', 'der Rest der anderen Fassung bleibt')
})

const APP = 'http://localhost:5352'
const tmp = mkdtempSync(join(tmpdir(), 'pw-merge-'))
let server
before(async () => {
  server = spawn('node', ['server/index.ts'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: '5352', APP_LANG: 'de', DATA_DIR: join(tmp, 'data'), INBOX_DIR: join(tmp, 'inbox'), NODE_OPTIONS: '--disable-warning=ExperimentalWarning' },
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
const call = async (method, path, body) => {
  const r = await fetch(APP + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, body: await r.json().catch(() => null) }
}

test('Server: zwei Schreibende im selben Notizbuch', async () => {
  const start = '# Gliederung\n## Einleitung\n- \n## Methoden\n- '
  await call('PUT', '/api/projects/p1', { id: 'p1', name: 'P', description: '', deadline: '', notebook: start, createdAt: 1, updatedAt: 1 })
  // Beide haben den Stand "start" geöffnet
  const app = start.replace('## Einleitung\n- ', '## Einleitung\n- Motivation')
  const agent = start.replace('## Methoden\n- ', '## Methoden\n- Umfrage')
  assert.equal((await call('PATCH', '/api/projects/p1', { notebook: app, $base: { notebook: start } })).status, 200)
  const r = await call('PATCH', '/api/projects/p1', { notebook: agent, $base: { notebook: start } })
  assert.equal(r.status, 200)
  assert.equal(r.body.merged.notebook, '# Gliederung\n## Einleitung\n- Motivation\n## Methoden\n- Umfrage', 'Agent bekommt die zusammengeführte Fassung zurück')
  assert.equal((await call('GET', '/api/projects/p1')).body.notebook, r.body.merged.notebook)

  // Jetzt dieselbe Zeile, verschieden: nichts wird gespeichert, beide Fassungen kommen zurück
  const now = r.body.merged.notebook
  await call('PATCH', '/api/projects/p1', { notebook: now.replace('Motivation', 'Motivation (App)'), $base: { notebook: now } })
  const clash = await call('PATCH', '/api/projects/p1', { notebook: now.replace('Motivation', 'Motivation (Agent)'), $base: { notebook: now } })
  assert.equal(clash.status, 409)
  assert.deepEqual(clash.body.conflicts, ['notebook'])
  assert.match(clash.body.current.notebook, /Motivation \(App\)/)
  assert.match((await call('GET', '/api/projects/p1')).body.notebook, /Motivation \(App\)/, 'App bleibt gespeichert')
})

test('Server: Steckbrief, verschiedene Felder gleichzeitig', async () => {
  const brief = { question: '', why: '', method: '' }
  await call('PUT', '/api/papers/a1', { id: 'a1', title: 'T', authors: '', year: '', tags: [], projectId: 'p1', brief, createdAt: 1, updatedAt: 1 })
  assert.equal((await call('PATCH', '/api/papers/a1', { brief: { ...brief, question: 'Frage von App' }, $base: { brief } })).status, 200)
  const r = await call('PATCH', '/api/papers/a1', { brief: { ...brief, method: 'Methode von Agent' }, $base: { brief } })
  assert.equal(r.status, 200)
  const saved = (await call('GET', '/api/papers/a1')).body.brief
  assert.equal(saved.question, 'Frage von App')
  assert.equal(saved.method, 'Methode von Agent')
  // Ohne $base wird direkt gespeichert
  assert.equal((await call('PATCH', '/api/papers/a1', { title: 'Neu' })).body.updated, 1)
})
