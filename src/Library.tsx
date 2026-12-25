import { mergeText } from './merge'
import { locale } from './lang'
import { validAnno } from './model'
import GitDialog from './GitSync'
import Home from './Home'
import LearnView from './LearnView'
import { useLiveQuery } from './live'
import { useEffect, useMemo, useRef, useState } from 'react'
import { go, openPaper } from './App'
import NavFoot from './Settings'
import Graphics from './Graphics'
import Menu, { type MenuItem } from './Menu'
import Tabs from './Tabs'
import { COLORS, colorOf } from './colors'
import {
  db,
  deletePaper,
  deleteProject,
  emptyBrief,
  uid,
  type Annotation,
  type Paper,
  type Project,
  type ReadStatus,
  SaveConflict,
  STATUS_LABEL,
} from './db'
import { citeInline, copyText, quoteWithCite, toBibFile } from './cite'
import { download, exportProject, safeName } from './export'
import Icon from './Icon'
import MapView from './MapView'
import ImportDialog from './ImportDialog'
import { exportItems } from './ExportMenu'
import { WebImportSetup } from './WebImport'
import RefsView from './RefsView'
import LatexView from './LatexView'
import PlanView from './PlanView'
import { readMeta } from './pdf'
import SearchView, { openAtHit } from './SearchView'
import { AutoText, BRIEF_FIELDS } from './Sidebar'
import { ensureIndexed } from './textindex'
import { enrichIdTitles, importPdf } from './importer'
import { findBrowserData, migrateBrowserData, skipMigration } from './migrate'
import { emptySource } from './db'

export type Scope = 'all' | 'none' | string // Projekt-ID
export type View = 'papers' | 'matrix' | 'graphics' | 'highlights' | 'search' | 'map' | 'refs' | 'latex' | 'plan' | 'notebook' | 'learn' | 'home'

const PROJECT_TABS: [View, string, string][] = [
  ['papers', 'Papers', 'grid'],
  ['matrix', 'Vergleich', 'table'],
  ['graphics', 'Grafiken', 'chart'],
  ['notebook', 'Notizbuch', 'book'],
  ['latex', 'LaTeX', 'quote'],
  // ab hier unter „Mehr“
  ['highlights', 'Markierungen', 'marker'],
  ['search', 'Suche', 'search'],
  ['map', 'Karte', 'map'],
  ['refs', 'Literatur', 'list'],
  ['plan', 'Leseplan', 'cards'],
]

export default function Library({ scope, view }: { scope: Scope; view: View }) {
  const projects = useLiveQuery(() => db.projects.orderBy('createdAt').toArray(), [])
  const allPapers = useLiveQuery(() => db.papers.toArray(), [])
  const annos = useLiveQuery(async () => (await db.annotations.toArray()).filter(validAnno), [])
  const [drag, setDrag] = useState(false)
  const [busy, setBusy] = useState(0)
  const [toast, setToast] = useState('')
  const [importing, setImporting] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  const project = projects?.find((p) => p.id === scope)
  const papers = useMemo(
    () =>
      (allPapers ?? []).filter((p) =>
        scope === 'all' ? true : scope === 'none' ? !p.projectId : p.projectId === scope,
      ),
    [allPapers, scope],
  )

  // Papers aus älteren Versionen / Backups im Hintergrund für die Volltextsuche indexieren
  // Papers aus dem Eingangsordner, älteren Versionen oder Backups im Hintergrund verarbeiten (Text + Metadaten)
  const pending = (allPapers ?? []).filter((p) => !p.indexed).length
  useEffect(() => {
    ensureIndexed()
      .then(() => enrichIdTitles())
      .then((n) => n && flash(`${n} Paper(s) mit echten Titeln und Autor:innen ergänzt`))
  }, [pending]) // eslint-disable-line react-hooks/exhaustive-deps

  const flash = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(''), 3500)
  }

  async function addFiles(files: FileList | File[]) {
    const pdfs = [...files].filter((f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'))
    if (!pdfs.length) return flash('Bitte PDF-Dateien verwenden.')
    setBusy((b) => b + pdfs.length)
    for (const f of pdfs) {
      try {
        await importPdf(await f.arrayBuffer(), f.name, project ? project.id : null)
      } catch (e) {
        flash(`„${f.name}“ konnte nicht gelesen werden: ${e}`)
      } finally {
        setBusy((b) => b - 1)
      }
    }
  }

  return (
    <div
      className="workspace"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDrag(true)
        }
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDrag(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDrag(false)
        if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files)
      }}
    >
      <ProjectNav scope={scope} view={view} projects={projects ?? []} papers={allPapers ?? []} flash={flash} />

      <main className="ws-main">
        <MigrationBanner flash={flash} />
        {view === 'home' ? (
          <Home papers={allPapers ?? []} projects={projects ?? []} />
        ) : view === 'learn' ? (
          <LearnView papers={papers} />
        ) : (
          <ScopeHeader scope={scope} project={project} papers={papers} annos={annos ?? []} flash={flash} />
        )}

        {project && <Tabs className="view-tabs" tabs={PROJECT_TABS} main={5} value={view} onChange={(v) => go(`/project/${project.id}/${v}`)} />}

        {view === 'search' && (
          <SearchView papers={papers} scopeLabel={project ? `Projekt „${project.name}“` : 'alle Papers'} />
        )}
        {project && view === 'graphics' && <Graphics project={project} papers={papers} />}
        {project && view === 'map' && <MapView project={project} papers={papers} />}
        {project && view === 'refs' && <RefsView projectId={project.id} papers={papers} />}
        {project && view === 'latex' && <LatexView key={project.id} project={project} papers={papers} />}
        {project && view === 'plan' && <PlanView project={project} papers={papers} />}
        {(view === 'papers' || (!project && view !== 'search' && view !== 'learn' && view !== 'home')) && (
          <PapersView
            papers={papers}
            annos={annos ?? []}
            projects={projects ?? []}
            onAdd={() => input.current?.click()}
            onImport={() => setImporting(true)}
          />
        )}
        {project && view === 'matrix' && <MatrixView papers={papers} />}
        {project && view === 'highlights' && <HighlightsView papers={papers} annos={annos ?? []} />}
        {project && view === 'notebook' && <NotebookView project={project} />}
      </main>

      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) addFiles(e.target.files)
          e.target.value = ''
        }}
      />
      {importing && <ImportDialog projectId={project ? project.id : null} onClose={() => setImporting(false)} flash={flash} />}
      {(busy > 0 || toast) && <div className="toast">{busy > 0 ? `Importiere ${busy} PDF…` : toast}</div>}
      {drag && (
        <div className="drop-overlay">PDF loslassen{project ? ` → „${project.name}“` : ''}</div>
      )}
    </div>
  )
}

/* ================= Übernahme aus der Browser-Version ================= */

function MigrationBanner({ flash }: { flash: (m: string) => void }) {
  const [found, setFound] = useState<{ papers: number; annotations: number } | null>(null)
  const [step, setStep] = useState('')
  useEffect(() => {
    findBrowserData().then(setFound)
  }, [])
  if (!found) return null
  return (
    <div className="migrate">
      <div>
        <b>Daten aus der Browser-Version gefunden:</b> {found.papers} Papers, {found.annotations} Markierungen & Notizen.
        <br />
        <small>{step || 'Übernimm sie auf den Server – danach liegen sie im Docker-Volume und sind für Claude/ChatGPT erreichbar. Die Browser-Kopie bleibt erhalten.'}</small>
      </div>
      <div className="migrate-actions">
        <button
          className="btn ghost"
          disabled={!!step}
          onClick={() => {
            skipMigration()
            setFound(null)
          }}
        >
          Nicht übernehmen
        </button>
        <button
          className="btn primary"
          disabled={!!step}
          onClick={async () => {
            try {
              const r = await migrateBrowserData(setStep)
              flash(`Übernommen: ${r.papers} Papers, ${r.annotations} Notizen`)
              setFound(null)
            } catch (e) {
              setStep(`Fehler: ${e instanceof Error ? e.message : e}`)
            }
          }}
        >
          Jetzt übernehmen
        </button>
      </div>
    </div>
  )
}

/* ================= Projekt-Navigation ================= */

function ProjectNav({
  scope,
  view,
  projects,
  papers,
  flash,
}: {
  scope: Scope
  view: View
  projects: Project[]
  papers: Paper[]
  flash: (m: string) => void
}) {
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  const create = async () => {
    const n = name.trim()
    setCreating(false)
    setName('')
    if (!n) return
    const id = uid()
    const now = Date.now()
    await db.projects.add({ id, name: n, description: '', deadline: '', notebook: '', createdAt: now, updatedAt: now })
    go('/project/' + id)
  }

  const count = (pid: string | null) => papers.filter((p) => (pid ? p.projectId === pid : !p.projectId)).length

  // Papers per Drag & Drop in ein Projekt verschieben
  const dropProps = (pid: string | null) => ({
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes('text/paper-id')) {
        e.preventDefault()
        setDropTarget(pid ?? 'none')
      }
    },
    onDragLeave: () => setDropTarget(null),
    onDrop: (e: React.DragEvent) => {
      const id = e.dataTransfer.getData('text/paper-id')
      setDropTarget(null)
      if (id) {
        e.preventDefault()
        e.stopPropagation()
        db.papers.update(id, { projectId: pid })
        flash(pid ? `Verschoben nach „${projects.find((p) => p.id === pid)?.name}“` : 'Aus dem Projekt entfernt')
      }
    },
  })

  return (
    <nav className="ws-nav">
      <div className="brand" onClick={() => go('/')}>
        <span className="brand-mark" />
        Paper Worker
      </div>

      <button className={'nav-item' + (view === 'home' ? ' on' : '')} onClick={() => go('/')}>
        <Icon name="home" size={16} /> Start
      </button>
      <button className={'nav-item' + (scope === 'all' && view === 'papers' ? ' on' : '')} onClick={() => go('/papers')}>
        <Icon name="inbox" size={16} /> Alle Papers <b>{papers.length}</b>
      </button>
      <button className={'nav-item' + (view === 'learn' ? ' on' : '')} onClick={() => go('/learn')}>
        <Icon name="cards" size={16} /> Heute lernen
      </button>
      <button className={'nav-item' + (scope === 'all' && view === 'search' ? ' on' : '')} onClick={() => go('/search')}>
        <Icon name="search" size={16} /> Suche
      </button>

      <div className="nav-head">
        Projekte
        <button className="icon-btn" title="Neues Projekt" onClick={() => setCreating(true)}>
          <Icon name="plus" size={15} />
        </button>
      </div>
      {projects.map((p) => (
        <button
          key={p.id}
          className={'nav-item' + (scope === p.id ? ' on' : '') + (dropTarget === p.id ? ' drop' : '')}
          onClick={() => go('/project/' + p.id)}
          {...dropProps(p.id)}
        >
          <Icon name="folder" size={16} /> <span className="ellipsis">{p.name}</span> <b>{count(p.id)}</b>
        </button>
      ))}
      {projects.length > 0 && (count(null) > 0 || scope === 'none') && (
        <button
          className={'nav-item' + (scope === 'none' ? ' on' : '') + (dropTarget === 'none' ? ' drop' : '')}
          onClick={() => go('/unsorted')}
          {...dropProps(null)}
        >
          <Icon name="inbox" size={16} /> Ohne Projekt <b>{count(null)}</b>
        </button>
      )}
      {creating ? (
        <input
          className="nav-input"
          autoFocus
          placeholder="Projektname, z.B. Survey LLM-Agents"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') create()
            if (e.key === 'Escape') setCreating(false)
          }}
          onBlur={create}
        />
      ) : (
        !projects.length && (
          <button className="nav-item muted" onClick={() => setCreating(true)}>
            + Erstes Projekt anlegen
          </button>
        )
      )}

      <NavFoot hasPapers={papers.length > 0} flash={flash} />
    </nav>
  )
}

/* ================= Kopfbereich ================= */

function ScopeHeader({
  scope,
  project,
  papers,
  annos,
  flash,
}: {
  scope: Scope
  project?: Project
  papers: Paper[]
  annos: Annotation[]
  flash: (m: string) => void
}) {
  const ids = new Set(papers.map((p) => p.id))
  const mine = annos.filter((a) => ids.has(a.paperId) && a.type !== 'ink')
  const done = papers.filter((p) => p.status === 'gelesen').length
  const [git, setGit] = useState(false)

  const daysLeft = project?.deadline ? Math.ceil((new Date(project.deadline).getTime() - Date.now()) / 864e5) : null

  return (
    <header className="scope-head">
      <div className="scope-title">
        {project ? (
          <>
            {/* Mehrzeilig, damit lange Titel ganz zu lesen sind; gespeichert wird nur, was sich hier geändert hat */}
            <textarea
              className="title-input"
              rows={1}
              aria-label="Titel"
              defaultValue={project.name}
              key={project.id + project.name}
              onBlur={(e) => {
                const name = e.target.value.replace(/\s+/g, ' ').trim()
                if (name && name !== project.name) db.projects.update(project.id, { name })
              }}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            />
            <input
              className="desc-input"
              defaultValue={project.description}
              key={project.id + 'd' + project.description}
              placeholder="Beschreibung / Fragestellung des Surveys…"
              onBlur={(e) => e.target.value !== project.description && db.projects.update(project.id, { description: e.target.value })}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            />
          </>
        ) : (
          <h1>{scope === 'none' ? 'Ohne Projekt' : 'Alle Papers'}</h1>
        )}
        <div className="facts">
          <span>{papers.length === 1 ? '1 Paper' : `${papers.length} Papers`}</span>
          {papers.length > 0 && <span>{`${done} durchgearbeitet`}</span>}
          {mine.length > 0 && <span>{mine.length === 1 ? '1 Notiz' : `${mine.length} Notizen`}</span>}
          {project && (
            <label title="Abgabedatum">
              {daysLeft === null ? 'Abgabe festlegen' : daysLeft === 0 ? 'Heute Abgabe' : daysLeft === 1 ? 'Abgabe morgen' : daysLeft > 0 ? `Abgabe in ${daysLeft} Tagen` : 'Abgabe vorbei'}
              <input type="date" value={project.deadline} onChange={(e) => db.projects.update(project.id, { deadline: e.target.value })} />
            </label>
          )}
        </div>
      </div>
      <Menu
        title="Weitere Aktionen"
        label={<Icon name="more" />}
        items={[
          ...(papers.length ? [{ head: 'Exportieren' }, ...exportItems(project, papers, flash)] : []),
          ...(project
            ? ([
                ...(papers.length ? ['-' as const] : []),
                { label: 'Mit Git abgleichen', icon: 'git', act: () => setGit(true) },
                {
                  label: 'Projekt löschen',
                  icon: 'trash',
                  danger: true,
                  act: async () => {
                    if (!confirm(`Projekt „${project.name}“ löschen?`)) return
                    const withPapers = papers.length > 0 && confirm('Auch die Papers und alle Notizen darin löschen?\n(Abbrechen = Papers behalten)')
                    await deleteProject(project.id, withPapers)
                    go('/')
                  },
                },
              ] satisfies MenuItem[])
            : []),
        ]}
      />
      {project && git && <GitDialog projectId={project.id} onClose={() => setGit(false)} />}
    </header>
  )
}

/** „Vaswani, Shazeer et al.“ – die volle Liste steht im Tooltip. */
const shortAuthors = (a: string) => {
  const names = a.split(/;| and /).map((x) => x.trim()).filter(Boolean)
  const last = (n: string) => (n.includes(',') ? n.split(',')[0] : (n.split(/\s+/).pop() ?? n))
  return names.length > 2 ? `${last(names[0])} et al.` : names.map(last).join(' & ')
}

/* ================= Papers ================= */

type Sort = 'opened' | 'added' | 'title' | 'year'

function PapersView({
  papers,
  annos,
  projects,
  onAdd,
  onImport,
}: {
  papers: Paper[]
  annos: Annotation[]
  projects: Project[]
  onAdd: () => void
  onImport: () => void
}) {
  const [setupOpen, setSetupOpen] = useState(false)
  const fileIds = useLiveQuery(() => fetch('/api/files').then((r) => r.json() as Promise<{ id: string }[]>).then((l) => new Set(l.map((f) => f.id))), [])
  const [q, setQ] = useState('')
  const [status, setStatus] = useState<ReadStatus | ''>('')
  const [tag, setTag] = useState('')
  const [sort, setSort] = useState<Sort>(() => (localStorage.getItem('pw-sort') as Sort) || 'opened')
  useEffect(() => {
    localStorage.setItem('pw-sort', sort)
  }, [sort])

  const tags = [...new Set(papers.flatMap((p) => p.tags))].sort()
  const ql = q.trim().toLowerCase()
  const shown = papers
    .filter((p) => !status || p.status === status)
    .filter((p) => !tag || p.tags.includes(tag))
    .filter((p) => !ql || [p.title, p.authors, p.year, p.tags.join(' ')].join(' ').toLowerCase().includes(ql))
    .sort((a, b) =>
      sort === 'title'
        ? a.title.localeCompare(b.title)
        : sort === 'year'
          ? (b.year || '0').localeCompare(a.year || '0')
          : sort === 'added'
            ? b.addedAt - a.addedAt
            : b.openedAt - a.openedAt,
    )

  const statsFor = (pid: string) => {
    const mine = annos.filter((a) => a.paperId === pid)
    return {
      notes: mine.filter((a) => a.type !== 'ink').length,
      colors: COLORS.map((c) => ({ ...c, n: mine.filter((a) => a.type === 'highlight' && a.color === c.key).length })),
    }
  }

  if (!papers.length)
    return (
      <div className="empty" onClick={onAdd}>
        <div className="empty-sheet">
          <span className="hl-demo">PDF hierher ziehen</span>
          <p>oder klicken, um Papers auszuwählen</p>
          <small>Alles bleibt auf deinem Rechner – PDFs mit lesbaren Dateinamen.</small>
          <p>
            <button
              className="link"
              onClick={(e) => {
                e.stopPropagation()
                onImport()
              }}
            >
              oder Literatur aus Zotero / BibTeX / RIS importieren
            </button>
          </p>
        </div>
      </div>
    )

  return (
    <>
      <div className="filters">
        <div className="sb-search">
          <Icon name="search" size={15} />
          <input placeholder="Titel, Autor:in, Tag…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <select value={status} onChange={(e) => setStatus(e.target.value as ReadStatus | '')}>
          <option value="">Alle Status</option>
          <option value="neu">Neu</option>
          <option value="lese">In Arbeit</option>
          <option value="gelesen">Durchgearbeitet</option>
        </select>
        {tags.length > 0 && (
          <select value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">Alle Tags</option>
            {tags.map((t) => (
              <option key={t} value={t}>
                #{t}
              </option>
            ))}
          </select>
        )}
        <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          <option value="opened">Zuletzt geöffnet</option>
          <option value="added">Zuletzt hinzugefügt</option>
          <option value="title">Titel A–Z</option>
          <option value="year">Jahr (neu → alt)</option>
        </select>
        <span className="spacer" />
        <Menu
          className="btn primary"
          label={
            <>
              <Icon name="plus" size={15} /> Hinzufügen
            </>
          }
          items={[
            { label: 'PDFs auswählen', hint: 'oder einfach ins Fenster ziehen', icon: 'upload', act: onAdd },
            { label: 'Literatur importieren', hint: 'Zotero, BibTeX, RIS, CSL-JSON', icon: 'list', act: onImport },
            { label: 'Aus dem Browser speichern', hint: 'Lesezeichen und Eingangsordner einrichten', icon: 'link', act: () => setSetupOpen(true) },
          ]}
        />
        {setupOpen && <WebImportSetup onClose={() => setSetupOpen(false)} />}
      </div>

      <div className="grid">
        {shown.map((p) => {
          const s = statsFor(p.id)
          return (
            <article
              key={p.id}
              className="card"
              draggable
              onDragStart={(e) => e.dataTransfer.setData('text/paper-id', p.id)}
              onClick={(e) => openPaper(p.id, e.currentTarget)}
              title="Öffnen · in ein Projekt links ziehen zum Verschieben"
            >
              <div className="card-sheet">
                {s.colors
                  .filter((c) => c.n)
                  .map((c) => (
                    <span key={c.key} className="stripe" style={{ background: c.hex, flex: c.n }} title={`${c.label}: ${c.n}`} />
                  ))}
              </div>
              <div className="card-body">
                <h3>{p.title}</h3>
                <p className="authors" title={p.authors}>{[shortAuthors(p.authors), p.year].filter(Boolean).join(', ') || p.fileName}</p>
                {fileIds && !fileIds.has(p.id) && <span className="nopdf">PDF fehlt</span>}
                {p.tags.length > 0 && (
                  <div className="tags" title={p.tags.join(', ')}>
                    {p.tags.slice(0, 3).map((t) => (
                      <span key={t}>{t}</span>
                    ))}
                    {p.tags.length > 3 && <span>+{p.tags.length - 3}</span>}
                  </div>
                )}
                <div className="card-foot" onClick={(e) => e.stopPropagation()}>
                  <select
                    className={'status ' + p.status}
                    value={p.status}
                    title="Lesestand"
                    onChange={(e) => db.papers.update(p.id, { status: e.target.value as ReadStatus })}
                  >
                    {Object.entries(STATUS_LABEL).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                  <span className="muted">
                    {p.pageCount > 0 && `S. ${p.lastPage}/${p.pageCount}`}
                    {p.pageCount > 0 && s.notes > 0 && ' · '}
                    {s.notes > 0 && (s.notes === 1 ? '1 Notiz' : `${s.notes} Notizen`)}
                  </span>
                  <Menu
                    title="Weitere Aktionen"
                    label={<Icon name="more" size={16} />}
                    items={[
                      ...(projects.length
                        ? [
                            { head: 'Verschieben nach' },
                            ...projects.map((pr) => ({ label: pr.name, icon: 'folder', on: p.projectId === pr.id, act: () => void db.papers.update(p.id, { projectId: pr.id }) })),
                            ...(p.projectId ? [{ label: 'Ohne Projekt', icon: 'inbox', act: () => void db.papers.update(p.id, { projectId: null }) }] : []),
                            '-' as const,
                          ]
                        : []),
                      { label: 'Paper löschen', icon: 'trash', danger: true, act: () => void (confirm(`„${p.title}“ inkl. aller Notizen löschen?`) && deletePaper(p.id)) },
                    ]}
                  />
                </div>
              </div>
            </article>
          )
        })}
      </div>
    </>
  )
}

/* ================= Vergleichsmatrix ================= */

function MatrixView({ papers }: { papers: Paper[] }) {
  const sorted = [...papers].sort((a, b) => (a.year || '9999').localeCompare(b.year || '9999') || a.title.localeCompare(b.title))
  if (!papers.length) return <p className="muted pad">Noch keine Papers in diesem Projekt.</p>
  return (
    <div className="matrix-wrap">
      <p className="muted">Die Steckbriefe aller Papers nebeneinander. Klick in eine Zelle, um sie zu bearbeiten.</p>
      <table className="matrix">
        <thead>
          <tr>
            <th>Paper</th>
            {BRIEF_FIELDS.map(([k, label]) => (
              <th key={k}>{label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((p) => (
            <tr key={p.id}>
              <td className="m-paper">
                <button className="link" onClick={() => go('/paper/' + p.id)}>
                  {p.title}
                </button>
                <small title={p.authors}>{[shortAuthors(p.authors), p.year].filter(Boolean).join(', ')}</small>
                <span className={'status-dot ' + p.status} title={STATUS_LABEL[p.status]} />
              </td>
              {BRIEF_FIELDS.map(([k]) => (
                <td key={k}>
                  <MatrixCell paper={p} field={k} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function MatrixCell({ paper, field }: { paper: Paper; field: keyof Paper['brief'] }) {
  const [v, setV] = useState(paper.brief[field])
  const t = useRef(0)
  return (
    <AutoText
      value={v}
      minRows={2}
      placeholder="–"
      onChange={(nv) => {
        setV(nv)
        clearTimeout(t.current)
        t.current = window.setTimeout(async () => {
          // frischen Stand lesen, damit parallele Änderungen anderer Felder nicht verloren gehen
          const cur = await db.papers.get(paper.id)
          if (cur) db.papers.update(paper.id, { brief: { ...cur.brief, [field]: nv } })
        }, 400)
      }}
    />
  )
}

/* ================= Alle Markierungen ================= */

function HighlightsView({ papers, annos }: { papers: Paper[]; annos: Annotation[] }) {
  const [group, setGroup] = useState<'color' | 'paper'>('color')
  const [q, setQ] = useState('')
  const [colors, setColors] = useState<Set<string>>(new Set())
  const byId = new Map(papers.map((p) => [p.id, p]))
  const ql = q.trim().toLowerCase()
  const items = annos
    .filter((a) => byId.has(a.paperId) && a.type !== 'ink' && (a.text || a.comment || a.type === 'clip'))
    .filter((a) => !colors.size || colors.has(a.color))
    .filter((a) => !ql || `${a.text ?? ''} ${a.comment ?? ''} ${byId.get(a.paperId)!.title}`.toLowerCase().includes(ql))
    .sort((a, b) => a.page - b.page)

  const groups =
    group === 'color'
      ? COLORS.map((c) => ({ key: c.key, title: c.label, hex: c.hex, items: items.filter((a) => a.color === c.key) }))
      : papers.map((p) => ({ key: p.id, title: p.title, hex: '', items: items.filter((a) => a.paperId === p.id) }))

  const open = (a: Annotation) => {
    sessionStorage.setItem('pw-focus', JSON.stringify({ paperId: a.paperId, annoId: a.id }))
    openAtHit(a.paperId, '', a.page)
  }

  return (
    <div className="hl-view">
      <div className="filters">
        <div className="sb-search">
          <Icon name="search" size={15} />
          <input placeholder="Über alle Papers suchen…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="seg">
          <button className={'seg-btn txt' + (group === 'color' ? ' on' : '')} onClick={() => setGroup('color')}>
            nach Kategorie
          </button>
          <button className={'seg-btn txt' + (group === 'paper' ? ' on' : '')} onClick={() => setGroup('paper')}>
            nach Paper
          </button>
        </div>
        <div className="chip-row inline">
          {COLORS.map((c) => (
            <button
              key={c.key}
              className={'chip' + (colors.has(c.key) ? ' on' : '')}
              style={{ ['--c' as string]: c.hex }}
              onClick={() => {
                const s = new Set(colors)
                if (s.has(c.key)) s.delete(c.key)
                else s.add(c.key)
                setColors(s)
              }}
            >
              <i /> {c.label}
            </button>
          ))}
        </div>
      </div>
      {!items.length && <p className="muted pad">Keine Markierungen gefunden.</p>}
      {groups
        .filter((g) => g.items.length)
        .map((g) => (
          <section key={g.key} className="hl-group">
            <h3>
              {g.hex && <i className="dot-lg" style={{ background: g.hex }} />}
              {g.title} <small>{g.items.length}</small>
            </h3>
            {g.items.map((a) => (
              <div
                key={a.id}
                className="hl-row"
                style={{ borderLeftColor: colorOf(a.color).hex }}
                onClick={() => open(a)}
              >
                {a.type === 'clip' && a.image && <img className="hl-clip" src={a.image} alt={a.caption} />}
                {a.type === 'clip' && <p className="clip-caption">{a.caption || 'Ausschnitt'}</p>}
                {a.text && <blockquote>{a.text}</blockquote>}
                {a.comment && <p className="sb-comment">{a.comment}</p>}
                <div className="hl-row-foot">
                  <small className="muted">
                    {group === 'color' ? byId.get(a.paperId)!.title + ' · ' : ''}
                    {citeInline(byId.get(a.paperId)!, a.page)}
                  </small>
                  {(a.text || a.type === 'clip') && (
                    <button
                      className="cite-btn"
                      title="Wörtliches Zitat mit Beleg kopieren"
                      onClick={(e) => {
                        e.stopPropagation()
                        copyText(quoteWithCite(a, byId.get(a.paperId)!), 'Zitat kopiert')
                      }}
                    >
                      Zitieren
                    </button>
                  )}
                </div>
              </div>
            ))}
          </section>
        ))}
    </div>
  )
}

/* ================= Notizbuch ================= */

function NotebookView({ project }: { project: Project }) {
  const [text, setText] = useState(project.notebook)
  const [saved, setSaved] = useState(true)
  const [theirs, setTheirs] = useState<string | null>(null) // Konflikt: andere Fassung (Agent, zweiter Tab)
  const t = useRef(0)
  const latest = useRef(text)
  latest.current = text
  const base = useRef(project.notebook) // letzter bekannter Stand auf dem Server
  const dirty = useRef(false)

  const save = async (v: string) => {
    try {
      const merged = await db.projects.updateFrom(project.id, { notebook: v, updatedAt: Date.now() }, { notebook: base.current })
      const final = merged.notebook ?? v
      base.current = final
      // Andere haben an anderer Stelle geschrieben: zusammengeführte Fassung zeigen, sofern ich nicht schon weitertippe
      if (final !== v && latest.current === v) setText(final)
      if (latest.current === v || latest.current === final) {
        dirty.current = false
        setSaved(true)
      }
    } catch (e) {
      if (!(e instanceof SaveConflict)) throw e
      setTheirs(String(e.current.notebook ?? ''))
    }
  }
  // Änderungen von Agenten oder aus anderen Tabs live übernehmen, solange ich nichts Ungespeichertes habe
  useEffect(() => {
    if (dirty.current || theirs !== null || project.notebook === base.current) return
    base.current = project.notebook
    setText(project.notebook)
  }, [project.notebook]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () => () => {
      clearTimeout(t.current)
      if (!dirty.current) return
      // Beim Verlassen nie etwas verlieren: im Zweifel beide Fassungen markiert speichern
      const mine = latest.current
      db.projects.updateFrom(project.id, { notebook: mine, updatedAt: Date.now() }, { notebook: base.current }).catch((e) => {
        if (e instanceof SaveConflict) db.projects.update(project.id, { notebook: mergeText(base.current, mine, String(e.current.notebook ?? '')).text, updatedAt: Date.now() })
      })
    },
    [project.id], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const resolve = (how: 'both' | 'theirs' | 'mine') => {
    const other = theirs ?? ''
    const next = how === 'both' ? mergeText(base.current, text, other).text : how === 'theirs' ? other : text
    base.current = other
    setTheirs(null)
    setText(next)
    if (next === other) {
      dirty.current = false
      setSaved(true)
    } else save(next)
  }
  return (
    <div className="notebook">
      {theirs !== null && (
        <div className="save-conflict" role="alert">
          <div>
            <b>Dieselbe Stelle wurde inzwischen anders geändert – von einem Agenten oder in einem anderen Tab.</b> Deine Fassung ist noch nicht gespeichert.
          </div>
          <div className="study-btns">
            <button className="btn primary" onClick={() => resolve('both')} title="Beide Fassungen markiert einfügen – du räumst dann selbst auf">
              Beide behalten
            </button>
            <button className="btn ghost" onClick={() => resolve('theirs')}>
              Andere Fassung übernehmen
            </button>
            <button className="btn ghost" onClick={() => confirm('Die andere Änderung an dieser Stelle wird überschrieben. Fortfahren?') && resolve('mine')}>
              Meine behalten
            </button>
          </div>
        </div>
      )}
      <div className="nb-head">
        <span className="muted">
          Gliederung, Kategorien und Querverbindungen. Markdown erlaubt.
        </span>
        <span className={'save-state' + (saved ? '' : ' dirty')}>{theirs !== null ? 'Nicht gespeichert' : saved ? 'Gespeichert' : 'Speichert…'}</span>
      </div>
      <AutoText
        value={text}
        minRows={18}
        placeholder={'# Gliederung\n\n## 1. Einleitung\n- …\n\n## 2. Kategorien von Ansätzen\n- Paper A vs. Paper B: …'}
        onChange={(v) => {
          setText(v)
          setSaved(false)
          dirty.current = true
          clearTimeout(t.current)
          if (theirs === null) t.current = window.setTimeout(() => save(v), 500)
        }}
      />
    </div>
  )
}
