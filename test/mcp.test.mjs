import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

/** Die ganze Anwendung über MCP bedienen – gegen einen echten Server mit leerem Datenordner. */

const PORT = 5391
const URL_ = `http://127.0.0.1:${PORT}`
const dir = mkdtempSync(join(tmpdir(), 'pw-mcp-'))
let server
let client

/** Kleinstes gültiges PDF mit einer Textzeile je Seite. */
function pdf(...lines) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${lines.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${lines.length} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  lines.forEach((l, i) => {
    const s = `BT /F1 12 Tf 50 700 Td (${l}) Tj ET`
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, `<< /Length ${s.length} >>\nstream\n${s}\nendstream`)
  })
  let out = '%PDF-1.4\n'
  const at = objs.map((o, i) => {
    const pos = out.length
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
    return pos
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => String(p).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`
  return Buffer.from(out, 'latin1')
}

const raw = (name, args = {}) => client.callTool({ name, arguments: args })
async function call(name, args) {
  const r = await raw(name, args)
  const s = r.content.map((c) => c.text ?? '').join('\n')
  assert.ok(!r.isError, `${name}: ${s}`)
  return s
}
async function fails(name, args) {
  const r = await raw(name, args)
  assert.ok(r.isError, `${name} sollte scheitern`)
  return r.content[0].text
}
const id = (s) => /\[([\w-]{8,})\]/.exec(s)[1]
const version = (s, label = '') => new RegExp(`${label}[^\\n]*?version:? (\\w{12})`).exec(s)[1]
const rest = (path, method, body) => fetch(URL_ + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

before(async () => {
  server = spawn(process.execPath, ['server/index.ts'], { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dir, APP_LANG: 'en', INBOX_DIR: join(dir, 'inbox') }, stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; i < 100; i++) {
    if (await fetch(URL_ + '/api/health').then((r) => r.ok, () => false)) break
    await new Promise((r) => setTimeout(r, 100))
  }
  client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(URL_ + '/mcp')))
})
after(async () => {
  await client?.close()
  server?.kill()
  rmSync(dir, { recursive: true, force: true })
})

test('hochladen, lesen, markieren, löschen', async () => {
  const project = id(await call('create_project', { name: 'Survey', description: 'What is known?' }))
  const file = join(dir, "it's a paper.pdf")
  writeFileSync(file, pdf('Attention improves translation quality', 'Second page about limits'))
  const up = await call('upload_paper', { base64: readFileSync(file).toString('base64'), fileName: 'a.pdf', projectId: project })
  assert.match(up, /^Uploaded: .* 2 pages$/)
  const paper = id(up)
  assert.match(await call('upload_paper', { base64: readFileSync(file).toString('base64') }), /^Already in the library/)
  // Auch einen vorhandenen Pfad liest der Server nicht selbst, sonst käme ein Agent an fremde Dateien
  const run = await call('upload_paper', { path: file })
  assert.match(run, /^Run this command/)
  assert.match(execFileSync('sh', ['-c', run.split('\n\n')[1]], { encoding: 'utf8' }), new RegExp(paper), 'der Befehl funktioniert so, wie er dasteht')
  assert.match(await call('latex_upload_file', { projectId: project, path: 'figures/x.txt', localPath: file }), /^Run this command/)
  assert.match(await call('read_paper_text', { paperId: paper }), /Attention improves translation/)
  assert.match(await call('search_fulltext', { query: 'translation' }), /matches/)

  // Pfad: fertiger Befehl, sicher in Anführungszeichen
  const cmd = await call('upload_paper', { path: "/nowhere/o'neil.pdf", projectId: project })
  assert.match(cmd, /--data-binary @'\/nowhere\/o'\\''neil\.pdf' 'http:\/\/127\.0\.0\.1:5391\/api\/upload\?/)
  const sent = await fetch(/'(http[^']+)'/.exec(cmd)[1], { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdf('Another document entirely') })
  assert.equal(sent.status, 200)
  const second = (await sent.json()).id

  const anno = id(await call('add_highlights', { paperId: paper, highlights: [{ text: 'improves translation', comment: 'key' }, { text: 'not in there' }] }))
  await call('add_link', { fromPaperId: paper, toPaperId: second, type: 'builds' })
  assert.match(await call('get_paper', { paperId: paper }), new RegExp(`PDF: ${URL_}/api/files/${paper}`))
  assert.equal((await fetch(`${URL_}/api/files/${paper}`)).headers.get('content-type'), 'application/pdf')
  await call('delete_annotation', { annotationId: anno })

  assert.match(await fails('delete_paper', { paperId: second, confirmTitle: 'x' }), /Nothing was deleted/)
  const title = (await (await fetch(`${URL_}/api/papers/${second}`)).json()).title
  await call('delete_paper', { paperId: second, confirmTitle: title })
  assert.equal((await fetch(`${URL_}/api/files/${second}`)).status, 404)
  assert.deepEqual(await (await fetch(`${URL_}/api/links`)).json(), [])

  assert.match(await fails('delete_project', { projectId: project, confirmName: 'Surv' }), /Expected/)
  await call('delete_project', { projectId: project, confirmName: 'Survey', deletePapers: true })
  assert.match(await call('list_papers'), /No papers/)
})

test('Agent überschreibt nichts, was inzwischen in der App geschrieben wurde', async () => {
  const project = id(await call('create_project', { name: 'Notes' }))
  await call('update_notebook', { projectId: project, text: 'one\ntwo\nthree' })
  assert.match(await fails('update_notebook', { projectId: project, text: 'new', mode: 'replace' }), /version .*missing[\s\S]*one\ntwo\nthree/)

  const v = version(await call('get_project', { projectId: project }), 'Notebook')
  await rest(`/api/projects/${project}`, 'PATCH', { notebook: 'one\ntwo\nthree (app)' })
  assert.match(await call('update_notebook', { projectId: project, text: 'one (agent)\ntwo\nthree', mode: 'replace', version: v }), /were kept/)
  const book = async () => (await (await fetch(`${URL_}/api/projects/${project}`)).json()).notebook
  assert.equal(await book(), 'one (agent)\ntwo\nthree (app)')

  // dieselbe Zeile: nichts gespeichert, aktueller Stand + neue Version kommen zurück
  const refused = await fails('update_notebook', { projectId: project, text: 'ONE\ntwo\nthree', mode: 'replace', version: v })
  assert.equal(await book(), 'one (agent)\ntwo\nthree (app)')
  await call('update_notebook', { projectId: project, text: 'ONE\ntwo\nthree (app)', mode: 'replace', version: version(refused) })
  assert.equal(await book(), 'ONE\ntwo\nthree (app)')
  assert.match(await fails('update_notebook', { projectId: project, text: 'x', mode: 'replace', version: 'aaaaaaaaaaaa' }), /no longer known/)

  // Steckbrief: leere Felder ohne Version, gefüllte nur mit
  const paper = id(await call('import_references', { content: '@article{a, title={Some Work on Things}, author={Doe, Jane}, year={2020}}', projectId: project }))
  await call('update_brief', { paperId: paper, question: 'goal' })
  await call('update_brief', { paperId: paper, method: 'how' })
  assert.match(await fails('update_brief', { paperId: paper, question: 'other' }), /missing/)
  const bv = version(await call('get_paper', { paperId: paper }), 'Brief')
  await rest(`/api/papers/${paper}`, 'PATCH', { brief: { ...(await (await fetch(`${URL_}/api/papers/${paper}`)).json()).brief, method: 'how (app)' } })
  await call('update_brief', { paperId: paper, question: 'better goal', version: bv })
  const brief = (await (await fetch(`${URL_}/api/papers/${paper}`)).json()).brief
  assert.equal(brief.question, 'better goal')
  assert.equal(brief.method, 'how (app)')
})

test('LaTeX, Lernfragen, Backups, Sprache', async () => {
  const project = id(await call('create_project', { name: 'Tex' }))
  assert.match(await call('latex_list_files', { projectId: project, createIfMissing: true }), /chapters\/01-introduction\.tex/)
  assert.match(await fails('latex_write_file', { projectId: project, path: 'main.tex', content: 'x' }), /missing/)
  const main = await raw('latex_read_file', { projectId: project, path: 'main.tex' })
  await call('latex_write_file', { projectId: project, path: 'main.tex', content: main.content[0].text + '% end', version: version(main.content[1].text) })
  await call('latex_write_file', { projectId: project, path: 'chapters/02.tex', content: 'Text', addToMain: true })
  await call('latex_rename_file', { projectId: project, from: 'chapters/02.tex', to: 'chapters/03.tex' })
  await call('latex_upload_file', { projectId: project, path: 'figures/a.png', base64: 'iVBORw0KGgo=' })
  assert.match(await fails('latex_upload_file', { projectId: project, path: 'figures/a.png', base64: 'iVBORw0KGgo=' }), /already exists/)

  const paper = id(await call('import_references', { content: '@book{b, title={A Second Work on Things}, author={Roe, Max}, year={2021}}' }))
  const card = id(await call('add_flashcards', { paperId: paper, cards: [{ question: 'Why does it work?', answer: 'Because' }] }))
  assert.match(await call('get_flashcards', { paperId: paper }), /Why does it work/)
  assert.match(await call('record_flashcard_review', { cardId: card, knew: true }), /box 1/)
  assert.match(await call('get_flashcards', { paperId: paper }), /No study questions due/)
  await call('update_flashcard', { cardId: card, answer: 'Because of X' })
  await call('delete_flashcard', { cardId: card })

  const name = /: (\S+) \(/.exec(await call('create_backup'))[1]
  await call('update_paper', { paperId: paper, title: 'Changed', source: { venue: 'V' } })
  await fails('restore_backup', { name, confirm: 'no' })
  await call('restore_backup', { name, confirm: name })
  assert.match(await call('get_paper', { paperId: paper }), /A Second Work/)
  await call('delete_backup', { name, confirm: name })

  assert.match(await call('get_project_repo', { projectId: project }), /No repository/)
  await call('set_language', { language: 'de' })
  assert.match(await call('get_citation', { paperId: paper, page: 3 }), /S\. 3/)
  assert.match((await client.listTools()).tools.find((x) => x.name === 'delete_paper').title, /löschen/)
  await call('set_language', { language: 'en' })
  assert.match(await call('get_citation', { paperId: paper, page: 3 }), /p\. 3/)
})

test('Seiten ansehen, zeichnen, ausschneiden', async () => {
  const project = id(await call('create_project', { name: 'Marks' }))
  const paper = id(await call('upload_paper', { base64: pdf('Attention improves translation quality', 'Second page').toString('base64'), fileName: 'b.pdf', projectId: project }))
  const annos = async () => (await (await fetch(`${URL_}/api/annotations`)).json()).filter((a) => a.paperId === paper)
  const pic = (r) => Buffer.from(r.content.find((c) => c.type === 'image').data, 'base64')

  await call('add_highlights', { paperId: paper, highlights: [{ text: 'improves translation' }] })
  const [mark] = await annos()
  // „improves“ beginnt hinter „Attention “ bei x = 50 pt, Grundlinie 700 von 792 pt
  assert.equal(mark.pendingAnchor, false)
  assert.ok(mark.rects[0].x > 0.15 && mark.rects[0].x < 0.2 && mark.rects[0].y > 0.09 && mark.rects[0].y < 0.12, JSON.stringify(mark.rects))

  assert.equal(pic(await raw('get_page_image', { paperId: paper, page: 1, grid: true })).subarray(0, 2).toString('hex'), 'ffd8')
  assert.match(await fails('get_page_image', { paperId: paper, page: 9 }), /Page 9/)

  assert.match(await fails('add_drawing', { paperId: paper, page: 1, shapes: [{ shape: 'circle', text: 'translation' }, { shape: 'box', text: 'nowhere' }] }), /Nothing was drawn/)
  assert.equal((await annos()).length, 1)
  const shapes = ['circle', 'box', 'underline', 'strike', 'bracket', 'arrow', 'check', 'cross', 'question'].map((shape) => ({ shape, text: 'translation' }))
  await call('add_drawing', { paperId: paper, page: 1, shapes: [...shapes, { shape: 'freehand', points: [{ x: 0.1, y: 0.5 }, { x: 0.4, y: 0.6 }] }] })
  const ink = (await annos()).filter((a) => a.type === 'ink')
  assert.equal(ink.length, 12) // Kreuz und Fragezeichen haben je zwei Striche
  assert.ok(ink.every((a) => a.stroke.points.every(([x, y]) => x >= 0 && x <= 1 && y >= 0 && y <= 1)))
  await call('delete_annotation', { annotationId: id(await call('list_annotations', { paperId: paper, type: 'drawing' })) })

  const clip = await raw('add_clip', { paperId: paper, page: 1, rect: { x: 0.05, y: 0.08, w: 0.5, h: 0.06 }, caption: 'Title line' })
  assert.equal(pic(clip).subarray(1, 4).toString(), 'PNG')
  assert.equal((await raw('get_clip_image', { annotationId: id(clip.content[0].text) })).content.some((c) => c.type === 'image'), true)

  await call('arrange_map', { projectId: project, columns: [[paper]] })
  assert.deepEqual((await (await fetch(`${URL_}/api/projects/${project}`)).json()).mapLayout[paper], { x: 30, y: 50 })
  assert.match(await fails('arrange_map', { projectId: project, columns: [['x']] }), /Not in this project/)
})

test('Grafiken jeder Art: erstellen, ändern, ins Manuskript, löschen', async () => {
  const project = id(await call('create_project', { name: 'Figures' }))
  const nodes = [{ id: 'a', label: 'Data', color: 'blue' }, { id: 'b', label: 'Model', detail: '6 layers', group: 'g' }]
  const specs = {
    flow: { nodes, edges: [{ from: 'a', to: 'b', label: 'tokens' }], groups: [{ id: 'g', label: 'Training' }] },
    tree: { layout: 'mindmap', nodes: [{ id: 'r', label: 'Root' }, { id: 'x', label: 'X', parent: 'r' }, { id: 'y', label: 'Y', parent: 'r' }] },
    timeline: { events: [{ date: '2017', label: 'Transformer' }, { date: '2018', label: 'BERT' }] },
    chart: { type: 'bar', categories: ['A', 'B'], series: [{ name: 'BLEU', values: [28.4, null] }] },
    table: { columns: ['Open', 'Size'], rows: [{ label: 'One', cells: [true, 12] }] },
    stages: { stages: [{ title: 'Data', items: ['a'] }, { title: 'Result', items: ['b'] }] },
    svg: { svg: '<svg viewBox="0 0 100 50"><rect width="100" height="50" fill="#fff"/><circle cx="50" cy="25" r="9"/></svg>' },
  }
  const made = {}
  for (const [kind, rest] of Object.entries(specs)) {
    const r = await raw('create_graphic', { title: `The ${kind}`, projectId: project, spec: { kind, ...rest } })
    assert.ok(!r.isError, `${kind}: ${r.content[0].text}`)
    assert.equal(Buffer.from(r.content[1].data, 'base64').subarray(1, 4).toString(), 'PNG', kind)
    made[kind] = { id: id(r.content[0].text), version: version(r.content[0].text) }
  }
  assert.equal((await call('list_graphics', { projectId: project })).split('\n').length, 7)

  assert.match(await fails('create_graphic', { title: 'T', projectId: project, spec: { kind: 'flow', nodes, edges: [{ from: 'a', to: 'zz' }], groups: [{ id: 'g', label: 'G' }] } }), /node is missing/)
  assert.match(await fails('create_graphic', { title: 'T', projectId: project, spec: { kind: 'tree', nodes: [{ id: 'a', label: 'A', parent: 'b' }, { id: 'b', label: 'B', parent: 'a' }] } }), /cycle/)
  for (const evil of ['<script>1</script>', '<rect onload="x"/>', '<image href="https://evil.example/a.png"/>', '<foreignObject/>', '<rect style="fill:url(https://evil.example)"/>'])
    assert.match(await fails('create_graphic', { title: 'T', projectId: project, spec: { kind: 'svg', svg: `<svg viewBox="0 0 9 9">${evil}</svg>` } }), /Not allowed/, evil)

  const { id: graphicId, version: v } = made.flow
  const next = version(await call('update_graphic', { graphicId, version: v, caption: 'How it works' }))
  assert.match(await fails('update_graphic', { graphicId, version: v, title: 'Old' }), /Nothing was saved|changed/)
  assert.match(await call('get_graphic', { graphicId }), /How it works/)
  const tex = await call('add_graphic_to_latex', { graphicId })
  assert.match(tex, /figures\/the-flow-\w+\.pdf[\s\S]*\\caption\{How it works\}/)
  assert.match(await call('add_graphic_to_latex', { graphicId: made.svg.id }), /\.png/)
  assert.match(await call('latex_list_files', { projectId: project }), /the-flow-\w+\.pdf/)
  await call('delete_graphic', { graphicId, version: next })
  await call('delete_project', { projectId: project, confirmName: 'Figures' })
  assert.match(await call('list_graphics'), /No graphics/)
})

test('in draw.io gespeicherte Grafik: der Hinweis „Text is not SVG“ kommt nicht ins Bild', async () => {
  const body = '<rect width="90" height="40" fill="#e8f0fa" style="fill: light-dark(rgb(232, 240, 250), rgb(26, 33, 42));"/><switch><foreignObject><div>Data</div></foreignObject><text x="45" y="25">Data</text></switch>'
  const notice = '<switch><g requiredFeatures="http://www.w3.org/TR/SVG11/feature#Extensibility"/><a xlink:href="https://www.drawio.com/"><text x="50%" y="100%">Text is not SVG - cannot display</text></a></switch>'
  const wrap = (x) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="90" height="40" viewBox="0 0 90 40">${x}</svg>`
  const rows = [['dio-a', wrap(body)], ['dio-b', wrap(body + notice)], ['dio-c', wrap('')]].map(([id, svg]) => ({ id, paperId: null, projectId: null, title: id, spec: null, xml: '<mxfile/>', svg, updatedAt: 1 }))
  assert.ok((await rest('/api/diagrams/bulk', 'POST', rows)).ok)
  const png = async (x) => Buffer.from(await (await fetch(`${URL_}/api/graphics/${x}/png`)).arrayBuffer())
  const [a, b, blank] = await Promise.all(['dio-a', 'dio-b', 'dio-c'].map(png))
  assert.ok(a.equals(b))
  assert.ok(!a.equals(blank))
})

test('in der englischen Fassung bleibt kein deutscher Text', async () => {
  const seen = [client.getInstructions(), ...(await client.listTools()).tools.map((x) => JSON.stringify(x)), ...(await client.listPrompts()).prompts.map((x) => JSON.stringify(x))]
  for (const p of ['work_through_paper', 'quiz_me']) seen.push(JSON.stringify(await client.getPrompt({ name: p, arguments: { paperId: 'x' } })))
  for (const p of ['get_overview', 'list_projects', 'list_backups']) seen.push(await call(p))
  const german = /[äöüß„]|\b(und|oder|nicht|der|die|das|ein|eine|mit|für|Seiten|Kernaussage|Ergebnis|Papers? löschen)\b/
  assert.deepEqual(seen.filter((s) => german.test(s)).map((s) => s.slice(0, 200) + ' … ' + german.exec(s)[0]), [])
})

test('beide READMEs nennen genau die vorhandenen Werkzeuge', async () => {
  const tools = (await client.listTools()).tools.map((x) => x.name).sort()
  for (const file of ['README.md', 'README.de.md']) {
    const text = readFileSync(file, 'utf8')
    const table = text.split('\n').filter((l) => /^\| .* \| `[a-z_]+`/.test(l) && !/`[A-Z]/.test(l))
    assert.deepEqual(table.flatMap((l) => [...l.matchAll(/`([a-z_0-9]+)`/g)].map((m) => m[1])).sort(), tools, file)
    assert.match(text, new RegExp(`\\b${tools.length} (tools|Werkzeuge)`), file)
  }
})

test('fremde Webseiten kommen nicht an MCP und Upload', async () => {
  for (const path of ['/mcp', '/api/upload']) {
    const r = await fetch(URL_ + path, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(r.status, 403, path)
  }
})
