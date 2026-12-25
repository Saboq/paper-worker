/** Titel-Vergleichsschlüssel (wie serverseitig in refs.ts). */
export const titleKeyClient = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 90)
