import { useRef, useState } from 'react'
import { locale } from './lang'
import { createBackup as createFileBackup, restoreBackup as restoreFileBackup } from './backup'
import Icon from './Icon'
import { useLiveQuery } from './live'

export interface ServerBackup {
  name: string
  createdAt: number
  reason: string
  papers: number
  annotations: number
  projects: number
  pdfs: number
  bytes: number
}

export const fetchBackups = () =>
  fetch('/api/backups').then((r) => r.json() as Promise<{ backups: ServerBackup[]; dir: string }>)

const REASON: Record<string, string> = {
  automatisch: 'automatisch',
  manuell: 'manuell',
  'vor-wiederherstellung': 'vor Wiederherstellung',
}
export const when = (t: number) => {
  const d = new Date(t)
  const today = new Date().toDateString() === d.toDateString()
  return (today ? 'heute' : d.toLocaleDateString(locale())) + ', ' + d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
}

/**
 * Backups verwalten: automatische Sicherungen auf dem Server (täglich, 14 Stück),
 * manuell sichern, wiederherstellen – plus Export/Import als einzelne Datei (z.B. für einen anderen Rechner).
 */
export default function BackupDialog({ onClose, flash }: { onClose: () => void; flash: (m: string) => void }) {
  const data = useLiveQuery(fetchBackups, [])
  const [busy, setBusy] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)

  const act = async (label: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(label)
    try {
      await fn()
      flash(done)
    } catch (e) {
      flash(`Fehler: ${e instanceof Error ? e.message : e}`)
    } finally {
      setBusy('')
    }
  }
  const post = async (url: string) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? r.status)
    return r.json()
  }

  return (
    <div className="modal-back" onClick={() => !busy && onClose()}>
      <div className="modal backup-modal" onClick={(e) => e.stopPropagation()}>
        <h2>Backups</h2>
        <p className="muted">
          Automatisch einmal täglich, die letzten 14 bleiben erhalten (Speicherort: {data?.dir ?? '…'}). PDFs werden dabei nicht doppelt gespeichert.
        </p>
        <div className="flash-btns">
          <button className="btn primary" disabled={!!busy} onClick={() => act('Sichere…', () => post('/api/backups'), 'Backup erstellt')}>
            <Icon name="download" size={15} /> Jetzt sichern
          </button>
        </div>
        <div className="backup-list">
          {!data?.backups.length && <p className="muted pad">Noch keine Backups.</p>}
          {data?.backups.map((b) => (
            <div key={b.name} className="backup-row">
              <div>
                <b>{when(b.createdAt)}</b> <span className="muted">· {REASON[b.reason] ?? b.reason}</span>
                <br />
                <small className="muted">
                  {b.papers} Papers · {b.annotations} Notizen · {b.projects} Projekte · {(b.bytes / 1048576).toFixed(1)} MB
                </small>
              </div>
              <button
                className="cite-btn"
                disabled={!!busy}
                onClick={() =>
                  confirm(`Stand vom ${when(b.createdAt)} wiederherstellen?\n\nDer aktuelle Stand wird vorher automatisch gesichert und lässt sich jederzeit zurückholen.`) &&
                  act('Stelle wieder her…', () => post(`/api/backups/${encodeURIComponent(b.name)}/restore`), 'Wiederhergestellt – der vorherige Stand liegt als Backup bereit')
                }
              >
                Wiederherstellen
              </button>
              <button
                className="icon-btn"
                title="Backup löschen"
                disabled={!!busy}
                onClick={() =>
                  confirm(`Backup vom ${when(b.createdAt)} endgültig löschen?`) &&
                  act('Lösche…', () => fetch(`/api/backups/${encodeURIComponent(b.name)}`, { method: 'DELETE' }), 'Backup gelöscht')
                }
              >
                <Icon name="trash" size={14} />
              </button>
            </div>
          ))}
        </div>

        <h3>Als Datei (z.B. für einen anderen Rechner)</h3>
        <div className="flash-btns">
          <button
            className="btn"
            disabled={!!busy}
            onClick={() =>
              act(
                'Exportiere…',
                async () => {
                  const blob = await createFileBackup()
                  const a = document.createElement('a')
                  a.href = URL.createObjectURL(blob)
                  a.download = `paper-worker-backup-${new Date().toLocaleDateString('sv-SE')}.json`
                  a.click()
                },
                'Backup-Datei gespeichert',
              )
            }
          >
            <Icon name="download" size={15} /> Exportieren
          </button>
          <button className="btn" disabled={!!busy} onClick={() => fileInput.current?.click()}>
            <Icon name="upload" size={15} /> Datei einspielen
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) act('Spiele ein…', () => restoreFileBackup(f), 'Backup-Datei eingespielt')
            }}
          />
        </div>
        {busy && <p className="ok-text">{busy}</p>}
      </div>
    </div>
  )
}
