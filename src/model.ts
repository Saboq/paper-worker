/**
 * Gemeinsames Datenmodell für Browser und Server (ohne Browser-/Node-Abhängigkeiten).
 * Wird vom Frontend (src/db.ts) und vom Server inkl. MCP (server/) genutzt.
 */

/** Strukturierter "Steckbrief" – genau das, was man später im Survey-Paper braucht. */
export interface Brief {
  who: string // Wer? Autor:innen, Institution, Community
  question: string // Was? Forschungsfrage / Problem
  why: string // Warum? Motivation & Forschungslücke
  method: string // Wie? Ansatz / Methode
  materials: string // Womit? Daten, Modelle, Werkzeuge
  context: string // Wo & wann? Venue, Jahr, Setting
  findings: string // Was kommt heraus? Zentrale Ergebnisse
  evaluation: string // Wie belastbar? Evaluation, Metriken, Baselines
  limitations: string // Was fehlt? Schwächen & offene Fragen
  relevance: string // Was bedeutet das für mich? Relevanz fürs Survey
}

/** Die W-Fragen des Steckbriefs – eine Quelle für Oberfläche, Vergleich, Export und MCP. */
export const BRIEF_SCHEMA: { key: keyof Brief; label: string; en: string; hint: string }[] = [
  { key: 'question', label: 'Was ist das Ziel des Papers?', en: 'What is the goal of the paper?', hint: 'Welches Problem wird gelöst, welche Frage beantwortet, welcher Beitrag wird beansprucht?' },
  { key: 'why', label: 'Was ist der aktuelle Stand der Forschung?', en: 'What is the current state of research?', hint: 'Welche Vorarbeiten gibt es, was können sie nicht – welche Lücke schließt das Paper?' },
  { key: 'method', label: 'Wie sind die Autoren vorgegangen?', en: 'How did the authors proceed?', hint: 'Vorgehen, Daten, Modelle, Versuchsaufbau, Evaluation.' },
  { key: 'findings', label: 'Was sind die Ergebnisse?', en: 'What are the results?', hint: 'Zentrale Ergebnisse mit Zahlen und Kernaussagen.' },
]
// Weitere (ältere) Brief-Felder bleiben gespeichert, werden aber nicht mehr angezeigt.


export type ReadStatus = 'neu' | 'lese' | 'gelesen'
export const STATUS_LABEL: Record<ReadStatus, string> = { neu: 'Neu', lese: 'In Arbeit', gelesen: 'Durchgearbeitet' }

export interface Project {
  id: string
  name: string
  description: string
  deadline: string // ISO-Datum (yyyy-mm-dd) oder ''
  notebook: string // freie Synthese-Notizen fürs Survey
  mapLayout?: Record<string, { x: number; y: number }> // Positionen auf der Zitationskarte
  createdAt: number
  updatedAt: number
}

export interface Paper {
  id: string
  projectId: string | null
  title: string
  authors: string
  year: string
  fileName: string
  addedAt: number
  openedAt: number
  pageCount: number
  lastPage: number
  zoom: number
  status: ReadStatus
  tags: string[]
  brief: Brief
  // ---- Quelle / Zitieren (v3) ----
  source: Source
  indexed: boolean // Volltext extrahiert?
  detectedId: string // im PDF gefundene DOI / arXiv-ID (Vorschlag)
  sha256?: string // Prüfsumme des PDFs – erkennt doppelte Importe
  citationCount?: number // laut Semantic Scholar
  citationCountAt?: number
}

export type EntryType = 'article' | 'inproceedings' | 'misc' | 'book' | 'phdthesis' | 'techreport'

export interface Source {
  entryType: EntryType
  venue: string // Journal / Konferenz / Verlag
  volume: string
  issue: string
  pages: string
  doi: string
  arxiv: string
  url: string
  citeKey: string // leer = automatisch
}


/** Extrahierter Text einer PDF-Seite für die Volltextsuche (klein geschrieben, normalisiert). */
export interface PageText {
  paperId: string
  page: number
  text: string
}

export const LINK_TYPES = [
  { key: 'builds', label: 'baut auf', color: '#3f7d4e', inverse: 'wird erweitert von' },
  { key: 'contradicts', label: 'widerspricht', color: '#c0392b', inverse: 'wird widersprochen von' },
  { key: 'supports', label: 'bestätigt', color: '#1f5fa8', inverse: 'wird bestätigt von' },
  { key: 'compares', label: 'vergleicht mit', color: '#b5762d', inverse: 'wird verglichen von' },
  { key: 'uses', label: 'nutzt Methode von', color: '#7a4fa0', inverse: 'Methode genutzt von' },
  { key: 'related', label: 'verwandt mit', color: '#8f8574', inverse: 'verwandt mit' },
] as const
export type LinkType = (typeof LINK_TYPES)[number]['key']
export const linkType = (k: string) => LINK_TYPES.find((t) => t.key === k) ?? LINK_TYPES[5]

/** Gerichteter Bezug: from → (type) → to, z.B. „A widerspricht B“. */
export interface PaperLink {
  id: string
  from: string
  to: string
  type: LinkType
  note: string
  evidenceId: string | null // optionale Markierung in "from" als Beleg
  createdAt: number
}

export interface PdfFile {
  id: string // = paper.id
  data: ArrayBuffer
}

/** Alle Koordinaten sind relativ zur Seite (0..1) – dadurch zoom-unabhängig. */
export interface NRect {
  x: number
  y: number
  w: number
  h: number
}

export interface Stroke {
  points: [number, number][]
  width: number // relativ zur Seitenbreite
  ink: string // Stiftfarbe (hex)
}

export type AnnoType = 'highlight' | 'note' | 'ink' | 'clip'

export interface Annotation {
  id: string
  paperId: string
  page: number // 1-basiert
  type: AnnoType
  color: string // Schlüssel aus COLORS
  private?: boolean // kommt nie in ein verbundenes Git-Repository
  createdAt: number
  updatedAt: number
  rects?: NRect[] // highlight
  text?: string // markierter Text
  comment?: string // Randnotiz / Kommentar
  pos?: { x: number; y: number } // note
  stroke?: Stroke // ink
  image?: string // clip: Ausschnitt als PNG-Data-URL
  caption?: string // clip: Beschriftung
  pendingAnchor?: boolean // von der KI angelegt: Position wird beim Anzeigen im Text gesucht
  // Lernen (Karteikasten)
  box?: number
  due?: number
}

/* ---------- Erweiterungen (Server-Version) ---------- */

/** Ein Eintrag aus dem Literaturverzeichnis eines Papers. */
export interface Reference {
  raw: string // Originalzeile
  title: string
  year: string
  firstAuthor: string // Nachname der Erstautor:in
  doi: string
  arxiv: string
  key: string // normalisierter Vergleichsschlüssel (Titel)
  matchedPaperId: string | null // ist das zitierte Werk in der Bibliothek?
}

export interface PaperReferences {
  id: string // = paperId
  paperId: string
  refs: Reference[]
  parsedAt: number
}

/** Lesesitzung für Leseplan & Statistik (ein Eintrag pro Paper und Tag). */
export interface ReadingDay {
  id: string // `${paperId}:${date}`
  paperId: string
  projectId: string | null
  date: string // yyyy-mm-dd
  seconds: number
  pages: number[] // auf diesem Tag gesehene Seiten
}

/** Survey-Entwurf eines Projekts: Kapitel mit Textblöcken und Zitat-Blöcken. */
export interface DraftBlock {
  id: string
  kind: 'text' | 'quote'
  text: string // Fließtext (Markdown) bzw. zitierter Text
  annoId?: string
  paperId?: string
  page?: number
}
export interface DraftSection {
  id: string
  title: string
  blocks: DraftBlock[]
}
export interface Draft {
  id: string // = projectId
  projectId: string
  title: string
  sections: DraftSection[]
  updatedAt: number
}

export const emptySource = (): Source => ({
  entryType: 'article',
  venue: '',
  volume: '',
  issue: '',
  pages: '',
  doi: '',
  arxiv: '',
  url: '',
  citeKey: '',
})

export const emptyBrief = (): Brief => Object.fromEntries(BRIEF_SCHEMA.map((f) => [f.key, ''])) as unknown as Brief

/** Ergänzt Felder, die ältere Datensätze (z.B. aus alten Backups) nicht haben. */
export const normalizePaper = (p: Paper): Paper => ({
  ...p,
  projectId: p.projectId ?? null,
  tags: p.tags ?? [],
  brief: { ...emptyBrief(), ...(p.brief ?? {}) },
  source: { ...emptySource(), ...(p.source ?? {}) },
  indexed: p.indexed ?? false,
  detectedId: p.detectedId ?? '',
})

export const uid = () => crypto.randomUUID()

/** Tabellen, die der Server verwaltet (+ "files" für die PDFs). */
export const TABLES = ['projects', 'papers', 'annotations', 'texts', 'links', 'references', 'reading', 'drafts', 'diagrams', 'cards'] as const
export type TableName = (typeof TABLES)[number]
/** Felder, nach denen gefiltert werden kann (where(...).equals / anyOf). */
export const INDEXED_FIELDS = ['paperId', 'projectId', 'from', 'to', 'date'] as const

/** Lernkarte: eigene Frage – oder nur der Lernstand einer Steckbrief-Frage (id = paperId:brief:feld). */
export interface StudyCard {
  id: string
  paperId: string
  question?: string
  answer?: string
  box: number
  due: number // 0 = noch nie beantwortet
}

/** Grafik zu einem Paper oder Projekt. Ältere Einträge (eine je Paper) haben id = paperId und keinen Titel. */
export interface Diagram {
  id: string
  paperId: string | null
  projectId?: string | null
  title?: string
  caption?: string
  spec?: { kind: string } | null // Beschreibung, aus der gezeichnet wurde (server/graphics.ts); fehlt nach Bearbeitung in draw.io
  xml: string // draw.io / mxGraph, leer bei freiem SVG
  svg: string // Vorschau
  createdAt?: number
  updatedAt: number
}

/** Nur vollständige Anmerkungen anzeigen – eine fehlerhafte (z. B. von einem Agenten) darf die Ansicht nicht leeren. */
export function validAnno(a: Annotation) {
  if (!a || typeof a.page !== 'number') return false
  if (a.type === 'note') return typeof a.pos?.x === 'number' && typeof a.pos?.y === 'number'
  if (a.type === 'ink') return Array.isArray(a.stroke?.points)
  if (a.type === 'highlight' || a.type === 'clip') return Array.isArray(a.rects) || !!a.pendingAnchor
  return false
}
