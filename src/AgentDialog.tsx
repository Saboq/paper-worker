import { useState } from 'react'
import { copyText } from './cite'
import Icon from './Icon'

/** Agenten verbinden: fertige Zeilen für Claude Code, Codex, Cursor und Claude Desktop. */
export default function AgentDialog({ onClose }: { onClose: () => void }) {
  const url = `${location.origin}/mcp`
  const json = (v: unknown) => JSON.stringify(v, null, 2)
  const clients = [
    { name: 'Claude Code', where: 'Im Terminal ausführen', code: `claude mcp add --scope user --transport http paper-worker ${url}` },
    { name: 'Codex', where: 'In ~/.codex/config.toml eintragen', code: `[mcp_servers.paper-worker]\nurl = "${url}"` },
    { name: 'Cursor', where: 'In ~/.cursor/mcp.json eintragen', code: json({ mcpServers: { 'paper-worker': { url } } }) },
    { name: 'Claude Desktop', where: 'In claude_desktop_config.json eintragen (braucht Node.js)', code: json({ mcpServers: { 'paper-worker': { command: 'npx', args: ['-y', 'mcp-remote', url] } } }) },
  ]
  const [pick, setPick] = useState(0)
  const [copied, setCopied] = useState(false)
  const c = clients[pick]

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="study-card form-modal git-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Agenten verbinden">
        <h2>Agenten verbinden</h2>
        <p className="muted">Ein verbundener Agent kann alles, was du hier kannst: PDFs hochladen, markieren und kommentieren, Steckbriefe füllen, Grafiken zeichnen, LaTeX schreiben. Du siehst es sofort in der App.</p>
        <div className="agent-tabs" role="tablist">
          {clients.map((x, i) => (
            <button
              key={x.name}
              role="tab"
              aria-selected={i === pick}
              className={i === pick ? 'on' : ''}
              onClick={() => {
                setPick(i)
                setCopied(false)
              }}
            >
              {x.name}
            </button>
          ))}
        </div>
        <div className="mcp-setup">
          <p>{c.where}</p>
          <pre data-no-i18n>{c.code}</pre>
          <button className="btn" onClick={() => (copyText(c.code), setCopied(true))}>
            <Icon name="copy" size={15} /> {copied ? 'Kopiert' : 'Kopieren'}
          </button>
        </div>
        <p className="muted">Danach zum Beispiel: „Lade alle PDFs aus meinem Ordner Downloads/Survey hoch und fülle die Steckbriefe aus.“</p>
        <div className="study-btns">
          <span className="spacer" />
          <button className="btn primary" onClick={onClose}>
            Schließen
          </button>
        </div>
      </div>
    </div>
  )
}
