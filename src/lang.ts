/**
 * Sprache der Anwendung – gemeinsam für Oberfläche und Server (samt MCP).
 * Die Oberfläche übersetzt ihre Texte über das Wörterbuch in i18n.tsx; alles, was der Server erzeugt
 * oder was in Dokumente geschrieben wird (Zitate, Berichte, Werkzeugtexte), geht durch t(de, en).
 */
export type Lang = 'de' | 'en'

let current: Lang = 'en'
export const lang = () => current
export const setLang = (l: Lang) => void (current = l)
export const isLang = (x: unknown): x is Lang => x === 'de' || x === 'en'

export const t = (de: string, en: string) => (current === 'de' ? de : en)
/** Für Datum und Zahlen. */
export const locale = () => (current === 'de' ? 'de-DE' : 'en-GB')

/** Ordnernamen für neue LaTeX-Dateien. */
export const texDirs = () => ({ chapters: t('kapitel', 'chapters'), figures: t('abbildungen', 'figures') })
