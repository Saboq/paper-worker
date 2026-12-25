import { useEffect, useState } from 'react'
import AgentDialog from './AgentDialog'
import BackupDialog, { fetchBackups, when } from './BackupDialog'
import { serverHealth, type ServerHealth } from './db'
import { LangSwitch } from './i18n'
import Icon from './Icon'
import { useLiveQuery, useServerOnline } from './live'
import ThemeSwitch from './ThemeSwitch'

/** Unterster Teil der Seitenleiste: Agenten, Einstellungen – und nur bei Bedarf eine Warnung. */
export default function NavFoot({ hasPapers, flash }: { hasPapers: boolean; flash: (m: string) => void }) {
  const [open, setOpen] = useState<'' | 'settings' | 'agents' | 'backups'>('')
  const online = useServerOnline()
  const backups = useLiveQuery(() => fetchBackups(), [])
  const last = backups?.backups[0]
  const old = hasPapers && !!backups && (!last || Date.now() - last.createdAt > 2 * 864e5)
  const close = () => setOpen('')
  return (
    <div className="nav-foot">
      {!online ? (
        <p className="nav-warn" role="status">
          Server nicht erreichbar. Änderungen werden gerade nicht gespeichert.
        </p>
      ) : (
        old && (
          <button className="nav-warn" onClick={() => setOpen('backups')}>
            {last ? 'Das letzte Backup ist älter als zwei Tage.' : 'Es gibt noch kein Backup.'}
          </button>
        )
      )}
      <button className="nav-item" onClick={() => setOpen('agents')}>
        <Icon name="link" size={16} /> Agenten verbinden
      </button>
      <button className="nav-item" onClick={() => setOpen('settings')}>
        <Icon name="settings" size={16} /> Einstellungen
      </button>
      {open === 'settings' && <Settings onClose={close} onBackups={() => setOpen('backups')} onAgents={() => setOpen('agents')} last={last ? when(last.createdAt) : ''} />}
      {open === 'agents' && <AgentDialog onClose={close} />}
      {open === 'backups' && <BackupDialog onClose={close} flash={flash} />}
    </div>
  )
}

function Settings({ onClose, onBackups, onAgents, last }: { onClose: () => void; onBackups: () => void; onAgents: () => void; last: string }) {
  const [health, setHealth] = useState<ServerHealth | null>(null)
  useEffect(() => {
    serverHealth().then(setHealth, () => {})
  }, [])
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal settings" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Einstellungen">
        <h2>Einstellungen</h2>
        <div className="set-row">
          <span>Design</span>
          <ThemeSwitch />
        </div>
        <div className="set-row">
          <span>Sprache</span>
          <LangSwitch />
        </div>
        <div className="set-row">
          <span>
            Backups <small>{last ? `Zuletzt: ${last}` : 'Noch keins'}</small>
          </span>
          <button className="btn" onClick={onBackups}>
            Verwalten
          </button>
        </div>
        <div className="set-row">
          <span>
            Agenten <small>Claude Code, Codex, Cursor und andere</small>
          </span>
          <button className="btn" onClick={onAgents}>
            Verbinden
          </button>
        </div>
        {health && (
          <p className="muted">
            {health.papers} Papers · {(health.pdfBytes / 1048576).toFixed(1)} MB PDFs
          </p>
        )}
        <div className="study-btns">
          <button className="btn primary" onClick={onClose}>
            Fertig
          </button>
        </div>
      </div>
    </div>
  )
}
