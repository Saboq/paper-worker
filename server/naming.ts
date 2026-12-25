import { parseAuthors } from '../src/cite.ts'
import type { Paper } from '../src/model.ts'

/** Zeichen, die in Dateinamen auf macOS/Windows/Linux Probleme machen. */
const BAD = /[\\/:*?"<>|\u0000-\u001f]/g

/**
 * Menschenlesbarer Dateiname, z.B. "Vaswani et al. (2017) - Attention Is All You Need.pdf".
 * Ohne Autor:innen: "Attention Is All You Need (2017).pdf".
 */
export function fileNameFor(p: Pick<Paper, 'title' | 'authors' | 'year'>, maxLen = 180): string {
  const fam = parseAuthors(p.authors ?? '').map((a) => a.family).filter(Boolean)
  const who = fam.length === 0 ? '' : fam.length === 1 ? fam[0] : fam.length === 2 ? `${fam[0]} & ${fam[1]}` : `${fam[0]} et al.`
  const year = (p.year ?? '').trim()
  const title = (p.title || 'Unbenanntes Paper').replace(/\s+/g, ' ').trim()
  const head = who ? `${who}${year ? ` (${year})` : ''} - ` : ''
  const tail = !who && year ? ` (${year})` : ''
  let base = `${head}${title}${tail}`
    .replace(/\s*:\s*/g, ' - ') // "BERT: Pre-training" → "BERT - Pre-training"
    .replace(/\//g, '-')
    .replace(BAD, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (base.length > maxLen) base = base.slice(0, maxLen - 1).replace(/[\s.,;-]+$/, '') + '…'
  base = base.replace(/^\.+/, '').replace(/[. ]+$/, '') // keine versteckten Dateien, kein Punkt am Ende (Windows)
  return (base || 'Paper') + '.pdf'
}

export { looksLikeIdTitle } from '../src/cite.ts'
