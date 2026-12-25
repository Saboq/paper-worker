/**
 * Textmarker mit Bedeutung: Jede Farbe steht für eine Kategorie.
 * So wird aus "bunt markiert" später eine sortierte Sammlung für das Survey.
 */
export const COLORS = [
  { key: 'yellow', label: 'Kernaussage', hex: '#f7d64a' },
  { key: 'green', label: 'Definition', hex: '#8fd18b' },
  { key: 'blue', label: 'Methode', hex: '#8cc4f0' },
  { key: 'orange', label: 'Ergebnis', hex: '#f5a85a' },
  { key: 'pink', label: 'Kritik / Frage', hex: '#f29bc4' },
] as const

export type ColorKey = (typeof COLORS)[number]['key']

export const colorOf = (key: string) => COLORS.find((c) => c.key === key) ?? COLORS[0]

export const INK_COLORS = ['#2b2620', '#c0392b', '#1f5fa8', '#2e7d32']
