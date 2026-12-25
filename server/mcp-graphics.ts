import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { COLORS, colorOf } from '../src/colors.ts'
import { citeInline, citeKey } from '../src/cite.ts'
import { t, texDirs } from '../src/lang.ts'
import { uid, type Annotation, type Diagram, type NRect, type Project } from '../src/model.ts'
import { COLOR_KEYS, draw, toLatexFile, toPng, type Spec } from './graphics.ts'
import * as latex from './latex.ts'
import { annosOf, pageRef, paper, papers, project, requireCurrent, text, versionOf } from './mcp-lib.ts'
import { pageJob } from './pageview.ts'
import * as store from './store.ts'

/** Sehen und zeichnen: Seitenbilder, Zeichnungen und Ausschnitte im PDF, freie Grafiken, Anordnung der Karte. */

const image = (bytes: Uint8Array, mimeType: string) => ({ type: 'image' as const, mimeType, data: Buffer.from(bytes).toString('base64') })
const INK = { black: '#2b2620', red: '#c0392b', blue: '#1f5fa8', green: '#2e7d32' } as const

/* ---------------- Grafiken ---------------- */

const color = z.enum(COLOR_KEYS).optional()
const specSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('flow'),
    direction: z.enum(['right', 'down']).optional(),
    nodes: z.array(z.object({ id: z.string(), label: z.string(), detail: z.string().optional(), color, group: z.string().optional().describe('id from groups') })).min(1).max(80),
    edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().optional(), dashed: z.boolean().optional() })).max(200),
    groups: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
  }).describe('Boxes and arrows, laid out automatically: pipelines, architectures, concept maps, causal chains'),
  z.object({
    kind: z.literal('tree'),
    layout: z.enum(['right', 'down', 'mindmap']).optional(),
    nodes: z.array(z.object({ id: z.string(), label: z.string(), detail: z.string().optional(), parent: z.string().optional().describe('id of the parent; omit for the root'), color })).min(1).max(150),
  }).describe('Taxonomy, outline, organisation chart or mind map; branches are coloured automatically'),
  z.object({
    kind: z.literal('timeline'),
    events: z.array(z.object({ date: z.string(), label: z.string(), detail: z.string().optional(), color })).min(1).max(60).describe('In chronological order'),
  }),
  z.object({
    kind: z.literal('chart'),
    type: z.enum(['bar', 'line', 'scatter']),
    xLabel: z.string().optional(),
    yLabel: z.string().optional(),
    categories: z.array(z.string()).optional().describe('For bar and line'),
    series: z.array(z.object({ name: z.string(), values: z.array(z.number().nullable()).optional().describe('One per category'), points: z.array(z.object({ x: z.number(), y: z.number(), label: z.string().optional() })).optional().describe('For scatter, or line with a numeric x axis') })).min(1).max(6),
  }).describe('Numbers from the papers. Use only figures that are really there'),
  z.object({
    kind: z.literal('table'),
    columns: z.array(z.string()).min(1).max(12),
    rows: z.array(z.object({ label: z.string(), cells: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).describe('One per column; true = check mark, false/null = dash') })).min(1).max(80),
  }).describe('Feature matrix comparing approaches or papers'),
  z.object({
    kind: z.literal('stages'),
    stages: z.array(z.object({ title: z.string(), items: z.array(z.string()).max(10), color })).min(2).max(7),
  }).describe('A method at a glance, left to right: data → approach → evaluation → result, with short concrete items'),
  z.object({ kind: z.literal('svg'), svg: z.string().min(20).max(500_000) }).describe('Anything else, drawn freely as a self-contained SVG with viewBox and white background. No scripts, foreignObject or external files'),
  z.object({ kind: z.literal('drawio'), xml: z.string().min(20).max(2_000_000) }).describe('draw.io XML (mxfile or mxGraphModel). The preview appears after it was opened and saved once in the app'),
])

const graphics = () => store.all('diagrams') as unknown as Diagram[]
const titleOf = (g: Diagram) => g.title || t('Methodik', 'Method')
const graphic = (id: string) => {
  const g = store.get('diagrams', id) as unknown as Diagram | undefined
  if (!g) throw new Error(t(`Grafik ${id} nicht gefunden. list_graphics zeigt alle IDs.`, `Graphic ${id} not found. list_graphics shows all IDs.`))
  return g
}
const source = (g: Diagram): Spec => (g.spec as Spec | undefined) ?? (g.xml ? { kind: 'drawio', xml: g.xml } : { kind: 'svg', svg: g.svg })
/** Worauf sich eine Version bezieht: alles, was update_graphic ersetzt. */
const state = (g: Diagram) => JSON.stringify({ title: titleOf(g), caption: g.caption ?? '', spec: source(g) })
const png = async (g: Diagram) => (g.svg ? [image(await toPng({ spec: g.spec as Spec | undefined, svg: g.svg }), 'image/png')] : [])

/* ---------------- Zeichnen im PDF ---------------- */

const rectSchema = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().positive().max(1), h: z.number().positive().max(1) })
const pointSchema = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
const clamp = (v: number) => Math.min(1, Math.max(0, v))
const bounds = (rs: NRect[]): NRect => {
  const x = Math.min(...rs.map((r) => r.x))
  const y = Math.min(...rs.map((r) => r.y))
  return { x, y, w: Math.max(...rs.map((r) => r.x + r.w)) - x, h: Math.max(...rs.map((r) => r.y + r.h)) - y }
}
type Pt = [number, number]
/** Punkte dicht setzen: Der Radierer der App trifft nur gespeicherte Punkte. */
const dense = (pts: Pt[]): Pt[] =>
  pts.flatMap((p, i) => {
    if (!i) return [p]
    const [a, b] = pts[i - 1]
    const n = Math.max(1, Math.ceil(Math.hypot(p[0] - a, p[1] - b) / 0.012))
    return Array.from({ length: n }, (_, k): Pt => [a + ((p[0] - a) * (k + 1)) / n, b + ((p[1] - b) * (k + 1)) / n])
  })

export function registerGraphicTools(s: McpServer) {
  s.registerTool(
    'create_graphic',
    {
      title: t('Grafik erstellen', 'Create graphic'),
      description:
        'Draws a graphic and saves it with a project or a paper: flow chart, tree/mind map, timeline, chart, comparison table, method stages, free SVG or draw.io. Layout and colours are automatic. You get the finished picture back: look at it and fix it with update_graphic if something is unclear. ' +
        'The user can edit it in draw.io; add_graphic_to_latex puts it into the manuscript.',
      inputSchema: { title: z.string().min(1), projectId: z.string().optional(), paperId: z.string().optional().describe('Give projectId or paperId'), caption: z.string().optional().describe('What it shows and where the facts come from (papers, pages)'), spec: specSchema },
    },
    async ({ title, projectId, paperId, caption, spec }) => {
      if (!projectId === !paperId) throw new Error(t('Bitte entweder projectId oder paperId angeben.', 'Please give either projectId or paperId.'))
      if (projectId) project(projectId)
      if (paperId) paper(paperId)
      const now = Date.now()
      const g: Diagram = { id: uid(), paperId: paperId ?? null, projectId: projectId ?? null, title, caption: caption ?? '', spec: spec.kind === 'drawio' ? undefined : spec, ...draw(spec as Spec), createdAt: now, updatedAt: now }
      const pic = await png(g)
      store.put('diagrams', g as unknown as Record<string, unknown>)
      return { content: [...text(`${t('Grafik gespeichert', 'Graphic saved')}: ${title} [${g.id}] · version: ${versionOf(state(g))}`).content, ...pic] }
    },
  )

  s.registerTool(
    'list_graphics',
    { title: t('Grafiken auflisten', 'List graphics'), description: 'Graphics of a project (including those of its papers), of one paper, or all.', inputSchema: { projectId: z.string().optional(), paperId: z.string().optional() }, annotations: { readOnlyHint: true } },
    async ({ projectId, paperId }) => {
      const byId = new Map(papers().map((p) => [p.id, p]))
      const list = graphics().filter((g) => (paperId ? g.paperId === paperId : !projectId || g.projectId === projectId || (!!g.paperId && byId.get(g.paperId)?.projectId === projectId)))
      return text(list.map((g) => `- [${g.id}] ${titleOf(g)} · ${source(g).kind}${g.paperId ? ` · Paper: ${byId.get(g.paperId)?.title ?? g.paperId}` : ''}${g.caption ? `\n  ${g.caption}` : ''}`).join('\n') || t('Noch keine Grafiken.', 'No graphics yet.'))
    },
  )

  s.registerTool(
    'get_graphic',
    { title: t('Grafik ansehen', 'View graphic'), description: 'Picture, description (spec) and version of a graphic.', inputSchema: { graphicId: z.string() }, annotations: { readOnlyHint: true } },
    async ({ graphicId }) => {
      const g = graphic(graphicId)
      return { content: [...text(state(g), `version: ${versionOf(state(g))}`).content, ...(await png(g))] }
    },
  )

  s.registerTool(
    'update_graphic',
    {
      title: t('Grafik ändern', 'Edit graphic'),
      description: 'Changes title, caption or the whole spec of a graphic. Returns the new picture.',
      inputSchema: { graphicId: z.string(), version: z.string().describe('version from get_graphic, create_graphic or update_graphic'), title: z.string().optional(), caption: z.string().optional(), spec: specSchema.optional() },
    },
    async ({ graphicId, version, title, caption, spec }) => {
      const g = graphic(graphicId)
      requireCurrent(state(g), version)
      const next: Diagram = { ...g, title: title ?? titleOf(g), caption: caption ?? g.caption ?? '', updatedAt: Date.now() }
      if (spec) Object.assign(next, { spec: spec.kind === 'drawio' ? undefined : spec }, draw(spec as Spec))
      const pic = await png(next)
      store.put('diagrams', next as unknown as Record<string, unknown>)
      return { content: [...text(`${t('Grafik aktualisiert', 'Graphic updated')}: ${next.title} · version: ${versionOf(state(next))}`).content, ...pic] }
    },
  )

  s.registerTool(
    'delete_graphic',
    { title: t('Grafik löschen', 'Delete graphic'), description: 'Deletes a graphic for good. Copies already placed in LaTeX stay.', inputSchema: { graphicId: z.string(), version: z.string().describe('version from get_graphic') }, annotations: { destructiveHint: true } },
    async ({ graphicId, version }) => {
      const g = graphic(graphicId)
      requireCurrent(state(g), version)
      store.del('diagrams', graphicId)
      return text(`${t('Grafik gelöscht', 'Graphic deleted')}: ${titleOf(g)}`)
    },
  )

  s.registerTool(
    'add_graphic_to_latex',
    {
      title: t('Grafik ins Manuskript legen', 'Add graphic to manuscript'),
      description: 'Saves a graphic as an image file in the LaTeX project (vector PDF where possible) and returns the figure code to insert with latex_write_file. Run it again after changing the graphic.',
      inputSchema: { graphicId: z.string(), projectId: z.string().optional().describe('Default: the project the graphic belongs to') },
    },
    async ({ graphicId, projectId }) => {
      const g = graphic(graphicId)
      const pid = projectId ?? g.projectId ?? (g.paperId ? paper(g.paperId).projectId : null)
      if (!pid) throw new Error(t('Bitte projectId angeben.', 'Please give projectId.'))
      const r = await graphicToLatex(g, project(pid))
      return text(`${r.path}\n\n${r.code}`)
    },
  )

  /* ---------------- Seiten sehen, zeichnen, ausschneiden ---------------- */

  s.registerTool(
    'get_page_image',
    {
      title: t('Seite ansehen', 'View page'),
      description:
        'Shows a page of the PDF as a picture, with highlights, notes and drawings. Use it to read figures, tables and equations and to check your drawings. Positions everywhere are fractions of the page: x 0–1 from the left, y 0–1 from the top. grid adds lines with these numbers, so you can read off positions for add_drawing and add_clip. region zooms in.',
      inputSchema: { paperId: z.string(), page: z.number().int().min(1), region: rectSchema.optional(), grid: z.boolean().default(false), annotations: z.boolean().default(true) },
      annotations: { readOnlyHint: true },
    },
    async ({ paperId, page, region, grid, annotations }) => {
      const p = paper(paperId)
      const marks = annotations ? annosOf([paperId]).filter((a) => a.page === page && a.type !== 'clip').map((a) => ({ rects: a.rects, text: a.pendingAnchor ? a.text : undefined, color: colorOf(a.color).hex, stroke: a.stroke, pos: a.pos })) : []
      const r = await pageJob(paperId, { page, image: { maxSide: 1500, rect: region, marks, grid, type: region ? 'image/png' : 'image/jpeg' } })
      return { content: [...text(`${p.title}, ${pageRef(page)}/${p.pageCount}`).content, image(r.image!, region ? 'image/png' : 'image/jpeg')] }
    },
  )

  const shape = z.object({
    shape: z.enum(['circle', 'box', 'underline', 'strike', 'bracket', 'arrow', 'line', 'freehand', 'check', 'cross', 'question']),
    text: z.string().min(2).optional().describe('Verbatim text on the page to draw around, under or next to'),
    rect: rectSchema.optional().describe('Instead of text: the area'),
    from: pointSchema.optional().describe('arrow/line: start'),
    to: pointSchema.optional().describe('arrow/line: end'),
    points: z.array(pointSchema).min(2).max(2000).optional().describe('freehand: the stroke'),
    color: z.enum(['black', 'red', 'blue', 'green']).default('red'),
    width: z.number().min(0.5).max(12).default(2).describe('Pen width in points'),
  })
  s.registerTool(
    'add_drawing',
    {
      title: t('Im PDF zeichnen', 'Draw in the PDF'),
      description: 'Draws with the pen on a page: circles, boxes, underlines, margin brackets, arrows, lines, check marks, or freehand. Anchor shapes to text where you can; otherwise read positions from get_page_image with grid. For plain highlighting use add_highlights.',
      inputSchema: { paperId: z.string(), page: z.number().int().min(1), shapes: z.array(shape).min(1).max(40) },
    },
    async ({ paperId, page, shapes }) => {
      paper(paperId)
      const wanted = shapes.filter((x) => x.text && !x.rect).map((x) => x.text!)
      const r = await pageJob(paperId, { page, find: wanted })
      const missing = wanted.filter((_, i) => !r.found[i].length)
      if (missing.length) throw new Error(`${t(`Auf Seite ${page} nicht gefunden`, `Not found on page ${page}`)}: ${missing.map((m) => `"${m}"`).join(', ')}. ${t('Es wurde nichts gezeichnet.', 'Nothing was drawn.')}`)
      const now = Date.now()
      const k = r.width / r.height
      let f = 0
      const out: Annotation[] = []
      for (const x of shapes) {
        const rects = x.rect ? [x.rect] : x.text ? r.found[f++] : []
        const strokes = strokesFor(x, rects, k)
        for (const pts of strokes)
          out.push({ id: uid(), paperId, page, type: 'ink', color: 'ink', caption: `${x.shape}${x.text ? `: ${x.text}` : ''}`, createdAt: now, updatedAt: now, stroke: { points: dense(pts).map(([a, b]) => [clamp(a), clamp(b)]), width: x.width / r.width, ink: INK[x.color] } })
      }
      store.bulkPut('annotations', out as unknown as Record<string, unknown>[])
      const check = await pageJob(paperId, { page, image: { maxSide: 1100, type: 'image/jpeg', marks: annosOf([paperId]).filter((a) => a.page === page && a.stroke).map((a) => ({ stroke: a.stroke })) } })
      return { content: [...text(`${t('Gezeichnet auf', 'Drawn on')} ${pageRef(page)}:\n${out.map((a) => `- [${a.id}] ${a.caption}`).join('\n')}`).content, image(check.image!, 'image/jpeg')] }
    },
  )

  s.registerTool(
    'add_clip',
    {
      title: t('Abbildung ausschneiden', 'Cut out figure'),
      description: 'Cuts a figure, table or equation out of a page and saves it as a clip with caption. Read the area from get_page_image with grid; check the returned picture and delete_annotation it if it is cut badly.',
      inputSchema: { paperId: z.string(), page: z.number().int().min(1), rect: rectSchema, caption: z.string().default(''), comment: z.string().default(''), color: z.enum(COLORS.map((c) => c.key) as [string, ...string[]]).default('orange') },
    },
    async ({ paperId, page, rect, caption, comment, color: c }) => {
      const p = paper(paperId)
      const area = { ...rect, w: Math.min(rect.w, 1 - rect.x), h: Math.min(rect.h, 1 - rect.y) }
      if (area.w < 0.01 || area.h < 0.005) throw new Error(t('Der Ausschnitt ist zu klein.', 'The clip is too small.'))
      const r = await pageJob(paperId, { page, image: { maxSide: 1600, rect: area, type: 'image/png' } })
      const now = Date.now()
      const pic = image(r.image!, 'image/png')
      const a: Annotation = { id: uid(), paperId, page, type: 'clip', color: c, rects: [area], image: `data:image/png;base64,${pic.data}`, caption, comment, createdAt: now, updatedAt: now }
      store.put('annotations', a as unknown as Record<string, unknown>)
      return { content: [...text(`${t('Ausschnitt gespeichert', 'Clip saved')} [${a.id}] ${citeInline(p, page)}`).content, pic] }
    },
  )

  s.registerTool(
    'arrange_map',
    {
      title: t('Karte anordnen', 'Arrange map'),
      description: 'Arranges the papers on the citation map of a project. Give columns (e.g. one per topic or school of thought, each a list of paper IDs from top to bottom), or exact positions in pixels (a card is about 236 × 76), or reset for the automatic order by year. Papers you do not mention keep their place.',
      inputSchema: { projectId: z.string(), columns: z.array(z.array(z.string())).optional(), positions: z.array(z.object({ paperId: z.string(), x: z.number().min(0).max(20000), y: z.number().min(0).max(20000) })).optional(), reset: z.boolean().default(false) },
    },
    async ({ projectId, columns, positions, reset }) => {
      const pr = project(projectId)
      const mine = new Set(papers().filter((p) => p.projectId === projectId).map((p) => p.id))
      const next: NonNullable<Project['mapLayout']> = reset ? {} : { ...(pr.mapLayout ?? {}) }
      columns?.forEach((col, i) => col.forEach((id, k) => (next[id] = { x: 30 + i * 320, y: 50 + k * 110 })))
      for (const q of positions ?? []) next[q.paperId] = { x: q.x, y: q.y }
      const foreign = [...(columns ?? []).flat(), ...(positions ?? []).map((q) => q.paperId)].filter((id) => !mine.has(id))
      if (foreign.length) throw new Error(`${t('Nicht in diesem Projekt', 'Not in this project')}: ${foreign.join(', ')}`)
      store.patch('projects', projectId, { mapLayout: next })
      return text(reset && !columns && !positions ? t('Karte ist wieder nach Jahr geordnet.', 'The map is ordered by year again.') : t('Karte angeordnet.', 'Map arranged.'))
    },
  )
}

/** Datei ins LaTeX-Projekt legen und den passenden Abbildungscode bauen (auch von der App genutzt). */
export async function graphicToLatex(g: Diagram, pr: Project) {
  if (!g.svg) throw new Error(t('Diese Grafik hat noch keine Vorschau. Öffne und speichere sie einmal in draw.io.', 'This graphic has no preview yet. Open and save it once in draw.io.'))
  if (!latex.hasProject(pr.id)) latex.initProject(pr.id, pr.name)
  const f = await toLatexFile({ spec: g.spec as Spec | undefined, svg: g.svg })
  const slug = titleOf(g).normalize('NFKD').replace(/ß/g, 'ss').replace(/[^\w\s-]/g, '').trim().toLowerCase().replace(/[\s_]+/g, '-').slice(0, 40) || 'graphic'
  const name = `${slug}-${g.id.slice(0, 4)}`
  const path = `${texDirs().figures}/${name}.${f.ext}`
  latex.writeProjectFile(pr.id, path, f.bytes)
  const tex = (s: string) => s.replace(/[\\{}]/g, '').replace(/([&%$#_])/g, '\\$1').replace(/~/g, '\\textasciitilde{}').replace(/\^/g, '\\textasciicircum{}')
  const from = g.paperId ? ` (${t('nach', 'based on')} \\citet{${citeKey(paper(g.paperId))}})` : ''
  const code = `\\begin{figure}[ht]\n  \\centering\n  \\includegraphics[width=\\linewidth]{${path}}\n  \\caption{${tex(g.caption || titleOf(g))}${from}}\n  \\label{fig:${name}}\n\\end{figure}`
  return { path, code }
}

function strokesFor(x: { shape: string; rect?: NRect; from?: { x: number; y: number }; to?: { x: number; y: number }; points?: { x: number; y: number }[] }, rects: NRect[], k: number): Pt[][] {
  const need = (ok: unknown, de: string, en: string) => {
    if (!ok) throw new Error(`${x.shape}: ${t(de, en)}`)
  }
  if (x.shape === 'freehand') {
    need(x.points, 'points fehlt.', 'points is missing.')
    return [x.points!.map((p) => [p.x, p.y])]
  }
  if (x.shape === 'arrow' || x.shape === 'line') {
    // Mit Textanker zeigt der Pfeil vom linken Rand auf die Stelle
    const b = rects.length ? bounds(rects) : null
    const to = x.to ?? (b ? { x: b.x - 0.008, y: b.y + b.h / 2 } : undefined)
    const from = x.from ?? (b && to ? { x: Math.max(0.01, to.x - 0.09), y: Math.max(0.01, to.y - 0.03) } : undefined)
    need(from && to, 'from und to (oder text) fehlen.', 'from and to (or text) are missing.')
    const a: Pt = [from!.x, from!.y]
    const e: Pt = [to!.x, to!.y]
    if (x.shape === 'line') return [[a, e]]
    const w = Math.atan2((e[1] - a[1]) / k, e[0] - a[0])
    const tip = (d: number): Pt => [e[0] - 0.02 * Math.cos(w + d), e[1] - 0.02 * Math.sin(w + d) * k]
    return [[a, e, tip(0.5), e, tip(-0.5)]]
  }
  need(rects.length, 'text oder rect fehlt.', 'text or rect is missing.')
  const b = bounds(rects)
  // Um Text herum eng, damit die Nachbarzeilen frei bleiben; um Abbildungen etwas Luft
  const [px, py] = x.rect ? [0.008, 0.008 * k] : [0.003, 0]
  const [cx, cy] = [b.x + b.w / 2, b.y + b.h / 2]
  switch (x.shape) {
    case 'circle':
      // Leicht eckiges Oval (Superellipse): umschließt den Text, ohne seine Enden zu schneiden
      return [
        Array.from({ length: 73 }, (_, i): Pt => {
          const w = (i / 72) * 2 * Math.PI - 2
          const bow = (v: number) => Math.sign(v) * Math.abs(v) ** 0.7
          return [cx + (b.w / 2 + px * 1.4) * bow(Math.cos(w)), cy + (b.h / 2) * 1.1 * bow(Math.sin(w)) + py * Math.sin(w)]
        }),
      ]
    case 'box':
      return [[[b.x - px, b.y - py], [b.x + b.w + px, b.y - py], [b.x + b.w + px, b.y + b.h + py], [b.x - px, b.y + b.h + py], [b.x - px, b.y - py]]]
    case 'underline':
      return rects.map((r): Pt[] => [[r.x, r.y + r.h], [r.x + r.w, r.y + r.h]])
    case 'strike':
      return rects.map((r): Pt[] => [[r.x, r.y + r.h * 0.55], [r.x + r.w, r.y + r.h * 0.55]])
    case 'bracket': {
      const l = Math.max(0.01, b.x - 0.02)
      return [[[l + 0.01, b.y], [l, b.y], [l, b.y + b.h], [l + 0.01, b.y + b.h]]]
    }
  }
  // Kleine Zeichen: mit Textanker links daneben, sonst in die angegebene Fläche
  const size = x.rect ? Math.min(b.w, b.h / k) : 0.018
  const [mx, my] = x.rect ? [cx, cy] : [Math.max(0.02, b.x - 0.025), cy]
  const at = (dx: number, dy: number): Pt => [mx + dx * size, my + dy * size * k]
  if (x.shape === 'check') return [[at(-0.5, 0), at(-0.12, 0.42), at(0.5, -0.5)]]
  if (x.shape === 'cross') return [[at(-0.4, -0.4), at(0.4, 0.4)], [at(0.4, -0.4), at(-0.4, 0.4)]]
  return [[at(-0.3, -0.35), at(-0.15, -0.55), at(0.1, -0.6), at(0.3, -0.45), at(0.3, -0.25), at(0.05, 0), at(0, 0.25)], [at(-0.02, 0.5), at(0.03, 0.55)]]
}

