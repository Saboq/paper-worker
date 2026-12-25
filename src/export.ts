import { db } from './db'
import { paperToMarkdown, projectMarkdown } from './mdexport'

export { paperToMarkdown }

export async function exportAll(): Promise<string> {
  const papers = await db.papers.orderBy('addedAt').toArray()
  const parts: string[] = []
  for (const p of papers) {
    const annos = await db.annotations.where('paperId').equals(p.id).toArray()
    parts.push(paperToMarkdown(p, annos))
  }
  return parts.join('\n\n---\n\n')
}

/** Projekt-Export: lädt die Daten und baut den Bericht. */
export async function exportProject(projectId: string): Promise<string> {
  const project = await db.projects.get(projectId)
  if (!project) return ''
  const papers = await db.papers.where('projectId').equals(projectId).toArray()
  const ids = papers.map((p) => p.id)
  const annos = ids.length ? await db.annotations.where('paperId').anyOf(ids).toArray() : []
  return projectMarkdown(project, papers, (id) => annos.filter((a) => a.paperId === id), await db.links.toArray())
}

/**
 * Datei herunterladen. Der Link wird kurz ins Dokument gehängt (Safari/Firefox ignorieren sonst den Klick)
 * und die Blob-Adresse erst später freigegeben (sonst bricht der Download ab).
 */
export function download(name: string, text: string | Blob, mime = 'text/markdown') {
  const blob = text instanceof Blob ? text : new Blob([text], { type: `${mime};charset=utf-8` })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}

/** CSV für Excel/Numbers (Semikolon + BOM, damit Umlaute und Spalten korrekt erkannt werden). */
export function toCsv(rows: (string | number)[][]) {
  const cell = (v: string | number) => {
    const s = String(v ?? '')
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return '\ufeff' + rows.map((r) => r.map(cell).join(';')).join('\r\n')
}

export const safeName = (s: string) =>
  s.replace(/[^\p{L}\p{N}\- ]+/gu, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'paper'
