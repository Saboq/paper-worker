import { useEffect, useState } from 'react'
import { locale } from './lang'

/** Projekt mit einem Git-Repository verbinden und abgleichen (Server: server/gitsync.ts). */
interface Repo {
  url: string
  branch: string
  folder: string
  hasToken: boolean
  lastSync?: number
  lastCommit?: string
  lastResult?: string
  lastError?: string
}

async function call(method: string, url: string, body?: unknown) {
  // Der Server nimmt Änderungen nur mit Content-Type an – auch wenn es (wie beim Abgleich) nichts mitzuschicken gibt
  const write = method !== 'GET'
  const r = await fetch(url, { method, headers: write ? { 'Content-Type': 'application/json' } : {}, body: write ? JSON.stringify(body ?? {}) : undefined })
  const data = await r.json().catch(() => null)
  if (!r.ok) throw new Error(data?.error ?? `Fehler ${r.status}`)
  return data
}

/** Link zum Repo im Browser – nur für bekannte Hosts sinnvoll, sonst die Adresse ohne .git */
const webUrl = (url: string) => (url.startsWith('https://') ? url.replace(/\.git$/, '') : '')

export default function GitDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const api = `/api/repo/${encodeURIComponent(projectId)}`
  const [repo, setRepo] = useState<Repo | null | undefined>(undefined)
  const [edit, setEdit] = useState(false)
  const [form, setForm] = useState({ url: '', branch: 'main', folder: '', token: '' })
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    call('GET', api).then((d: { repo: Repo | null }) => {
      setRepo(d.repo)
      if (d.repo) setForm({ url: d.repo.url, branch: d.repo.branch, folder: d.repo.folder, token: '' })
      else setEdit(true)
    }, (e) => setError(e.message))
  }, [api])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setMsg('')
    try {
      await fn()
    } catch (e) {
      setError((e as Error).message)
      call('GET', api).then((d: { repo: Repo | null }) => setRepo(d.repo), () => {})
    } finally {
      setBusy(false)
    }
  }
  const sync = () =>
    run(async () => {
      const r = (await call('POST', api + '/sync')) as { message: string }
      setMsg(r.message)
      setRepo(((await call('GET', api)) as { repo: Repo }).repo)
    })

  return (
    <div className="modal-back" onClick={onClose}>
      <form
        className="study-card form-modal git-modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault()
          run(async () => {
            const d = (await call('PUT', api, form)) as { repo: Repo }
            setRepo(d.repo)
            setEdit(false)
            setForm((f) => ({ ...f, token: '' }))
          })
        }}
      >
        <h2>Git</h2>
        <p className="muted">
          Ins Repository kommen LaTeX, <code>literatur.bib</code>, das Notizbuch und je Paper eine Markdown-Datei mit Steckbrief und Notizen – private Notizen nie. Zurück in die App kommt nur LaTeX. Ändern beide
          Seiten dieselbe Datei, liegt die Repo-Fassung als <code>.git-conflict</code> daneben.
        </p>
        {error && <p className="form-err">{error}</p>}
        {msg && <p className="form-ok">{msg}</p>}

        {repo && !edit && (
          <>
            <div className="git-status">
              <div>
                {webUrl(repo.url) ? (
                  <a href={webUrl(repo.url)} target="_blank" rel="noreferrer noopener">
                    {repo.url.replace(/^https:\/\//, '')}
                  </a>
                ) : (
                  repo.url
                )}
                <small className="muted">
                  {' '}
                  · {repo.branch}
                  {repo.folder && ` · Ordner ${repo.folder}`}
                </small>
              </div>
              <small className="muted">
                {repo.lastSync
                  ? `Zuletzt abgeglichen ${new Date(repo.lastSync).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' })}${repo.lastCommit ? ` · Commit ${repo.lastCommit}` : ''}`
                  : 'Noch nie abgeglichen'}
              </small>
              {repo.lastError && !error && <small className="git-err">Letzter Versuch: {repo.lastError}</small>}
            </div>
            <div className="study-btns">
              <button type="button" className="link" onClick={() => setEdit(true)}>
                Einstellungen
              </button>
              <button
                type="button"
                className="link"
                onClick={() => confirm('Verbindung zum Repository trennen? Im Repository selbst wird nichts gelöscht.') && run(async () => (await call('DELETE', api), setRepo(null), setEdit(true)))}
              >
                Trennen
              </button>
              <span className="spacer" />
              <button type="button" className="btn ghost" onClick={onClose}>
                Schließen
              </button>
              <button type="button" className="btn primary" disabled={busy} onClick={sync}>
                {busy ? 'Gleiche ab…' : 'Jetzt abgleichen'}
              </button>
            </div>
          </>
        )}

        {edit && (
          <>
            <label className="git-field">
              Repository (HTTPS)
              <input required placeholder="https://github.com/name/survey.git" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
            </label>
            <div className="git-row">
              <label className="git-field">
                Branch
                <input value={form.branch} onChange={(e) => setForm({ ...form, branch: e.target.value })} />
              </label>
              <label className="git-field">
                Ordner im Repo (optional)
                <input placeholder="z. B. paper-worker" value={form.folder} onChange={(e) => setForm({ ...form, folder: e.target.value })} />
              </label>
            </div>
            <label className="git-field">
              Zugangstoken
              <input type="password" autoComplete="off" placeholder={repo?.hasToken ? 'unverändert lassen' : 'Token mit Schreibrecht'} value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} />
            </label>
            <p className="muted git-help">
              <b>GitHub:</b> Settings → Developer settings → Fine-grained tokens, nur dieses Repository, „Contents: Read and write“.
              <br />
              <b>GitLab:</b> im Projekt Settings → Access tokens, Rolle Developer, Scope „write_repository“.
              <br />
              Das Token bleibt in deiner lokalen Datenbank und wird nie wieder angezeigt – auch Agenten sehen es nicht.
            </p>
            <div className="study-btns">
              <button type="button" className="btn ghost" onClick={() => (repo ? setEdit(false) : onClose())}>
                Abbrechen
              </button>
              <button className="btn primary" disabled={busy}>
                Speichern
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  )
}
