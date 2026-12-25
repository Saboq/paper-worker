import { lookup } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { t } from '../src/lang.ts'

/**
 * Sicheres Abrufen externer URLs (PDF-Downloads, Kataloge) – Schutz vor SSRF:
 *  - nur http/https
 *  - die tatsächlich verbundene IP wird geprüft (eigene DNS-Auflösung → kein DNS-Rebinding-Trick):
 *    keine privaten, Loopback-, Link-Local- oder Cloud-Metadaten-Adressen
 *  - Weiterleitungen werden einzeln erneut geprüft (max. 5), Größen- und Zeitlimit
 */
/** IPv6-Adresse (jede Schreibweise, auch mit eingebettetem IPv4) in 16 Bytes zerlegen. */
function v6bytes(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  if (v4) {
    const o = v4[1].split('.').map(Number)
    s = s.slice(0, -v4[1].length) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16)
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  const groups = [...head, ...Array(fill).fill('0'), ...tail]
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255])
}

function privateV4([a, b]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
  )
}

/**
 * Ist die Adresse intern / nicht öffentlich? Erkennt alle IPv6-Schreibweisen inkl. eingebetteter IPv4-Adressen
 * (::ffff:7f00:1, ::127.0.0.1, NAT64 64:ff9b::/96, 6to4 2002::/16) sowie ULA, Link-/Site-Local und Multicast.
 */
export function privateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '')
  if (isIP(clean) === 4) return privateV4(clean.split('.').map(Number))
  const b = v6bytes(clean)
  if (!b) return true // unklar → sicherheitshalber sperren
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0)
  if (zero(0, 16) || (zero(0, 15) && b[15] === 1)) return true // :: und ::1
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return privateV4(b.slice(12)) // ::ffff:a.b.c.d
  if (zero(0, 12)) return privateV4(b.slice(12)) // veraltet ::a.b.c.d
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return privateV4(b.slice(12)) // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return privateV4(b.slice(2, 6)) // 6to4
  if ((b[0] & 0xfe) === 0xfc) return true // fc00::/7 ULA
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true // fe80::/10 Link-Local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true // fec0::/10 Site-Local
  if (b[0] === 0xff) return true // Multicast
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true // Dokumentation
  return false
}

const safeLookup: typeof lookup = ((host: string, opts: object, cb: (e: Error | null, addr: string | { address: string; family: number }[], fam?: number) => void) => {
  lookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err, '', 0)
    const list = addrs as { address: string; family: number }[]
    const bad = list.find((a) => privateIp(a.address))
    if (bad) return cb(new Error(`Zugriff auf interne Adresse ${bad.address} verweigert`), '', 0)
    if ((opts as { all?: boolean }).all) cb(null, list)
    else cb(null, list[0].address, list[0].family)
  })
}) as typeof lookup

export interface FetchOpts {
  maxBytes?: number
  timeoutMs?: number
  headers?: Record<string, string>
  accept?: string
}

export async function safeFetch(url: string, opts: FetchOpts = {}): Promise<{ status: number; type: string; body: Buffer; finalUrl: string }> {
  const max = opts.maxBytes ?? 100 * 1024 * 1024
  let current = url
  for (let hop = 0; hop < 6; hop++) {
    const u = new URL(current)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Nur http/https-Adressen sind erlaubt')
    if (isIP(u.hostname.replace(/^\[|\]$/g, '')) && privateIp(u.hostname.replace(/^\[|\]$/g, ''))) throw new Error(t('Interne Adressen sind nicht erlaubt', 'Internal addresses are not allowed'))
    const res = await new Promise<{ status: number; type: string; location?: string; body: Buffer }>((ok, fail) => {
      const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
        u,
        {
          method: 'GET',
          lookup: safeLookup,
          headers: { 'User-Agent': 'PaperWorker/1.0 (+self-hosted reading tool)', Accept: opts.accept ?? '*/*', ...opts.headers },
          timeout: opts.timeoutMs ?? 60_000,
        },
        (r) => {
          const remote = r.socket?.remoteAddress
          if (remote && privateIp(remote)) {
            req.destroy(new Error(`Zugriff auf interne Adresse ${remote} verweigert`))
            return
          }
          const status = r.statusCode ?? 0
          if (status >= 300 && status < 400 && r.headers.location) {
            r.resume()
            return ok({ status, type: '', location: new URL(r.headers.location, u).toString(), body: Buffer.alloc(0) })
          }
          const chunks: Buffer[] = []
          let size = 0
          r.on('data', (c: Buffer) => {
            size += c.length
            if (size > max) {
              req.destroy(new Error(t('Datei zu groß', 'File too large')))
              return
            }
            chunks.push(c)
          })
          r.on('end', () => ok({ status, type: String(r.headers['content-type'] ?? ''), body: Buffer.concat(chunks) }))
          r.on('error', fail)
        },
      )
      req.on('timeout', () => req.destroy(new Error(t('Zeitüberschreitung', 'Timed out'))))
      req.on('error', fail)
      req.end()
    })
    if (res.location) {
      current = res.location
      continue
    }
    return { status: res.status, type: res.type, body: res.body, finalUrl: current }
  }
  throw new Error('Zu viele Weiterleitungen')
}

export async function fetchJson<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  const r = await safeFetch(url, { maxBytes: 5 * 1024 * 1024, timeoutMs: 20_000, accept: 'application/json', headers })
  if (r.status === 404) throw Object.assign(new Error('nicht gefunden'), { status: 404 })
  if (r.status === 429) throw Object.assign(new Error('Dienst ausgelastet – bitte kurz warten'), { status: 429 })
  if (r.status >= 400) throw new Error(`Dienst antwortet mit ${r.status}`)
  return JSON.parse(r.body.toString('utf8')) as T
}

/** PDF herunterladen und prüfen. Viele Verlage liefern HTML statt PDF (Paywall) → klare Meldung. */
export async function fetchPdf(url: string) {
  const r = await safeFetch(url, { accept: 'application/pdf,*/*;q=0.8' })
  if (r.status >= 400) throw new Error(`Download fehlgeschlagen (${r.status})`)
  if (r.body.subarray(0, 5).toString() !== '%PDF-') throw new Error(t('Die Adresse liefert kein PDF (evtl. Bezahlschranke oder Login nötig)', 'The address does not return a PDF (maybe a paywall or login)'))
  return { bytes: r.body, finalUrl: r.finalUrl }
}
