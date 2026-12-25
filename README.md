# Paper Worker

Read research papers like on paper – highlight, write in the margins, cite, compare, study – and turn them into a survey.
Everything stays on your computer, and AI agents such as Claude Code, Codex or Cursor can use the whole app.

[Deutsche Fassung](README.de.md)

## Start

With Docker (includes the LaTeX engine):

```bash
git clone https://github.com/Saboq/paper-worker.git
cd paper-worker
docker compose up -d --build
```

Open <http://localhost:5199>. Your data lives in the Docker volume `paper-worker-data` and survives updates.
`docker compose down` stops the app and keeps the data; `docker compose down -v` deletes it.

Without Docker you need Node.js 24 or newer:

```bash
npm install && npm run build && npm start
```

The data is then in `./data`. To compile LaTeX, also install [Tectonic](https://tectonic-typesetting.github.io) or TeX Live.

Switch between German and English under **Settings**. Citations, reports, LaTeX templates and agent answers follow the choice.

## Connect an agent

The app must be running. The same lines are in the app under **Connect agents**.

**Claude Code**

```bash
claude mcp add --scope user --transport http paper-worker http://localhost:5199/mcp
```

**Codex** – in `~/.codex/config.toml`:

```toml
[mcp_servers.paper-worker]
url = "http://localhost:5199/mcp"
```

**Cursor** – in `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "paper-worker": { "url": "http://localhost:5199/mcp" } } }
```

**Claude Desktop** – in `claude_desktop_config.json`:

```json
{ "mcpServers": { "paper-worker": { "command": "npx", "args": ["-y", "mcp-remote", "http://localhost:5199/mcp"] } } }
```

Then just ask, for example:

- “Upload all PDFs from `~/Downloads/survey` into a new project called Privacy.”
- “Work through the three unread papers: fill in the briefs and highlight the key claims.”
- “Which works do my papers cite that I don't have yet? Import the five most important ones.”
- “Draw the method of this paper as a flow chart and circle the key result on page 8.”
- “Write the chapter on evaluation in LaTeX, with page numbers for every claim, and compile it.”

### What agents can do

74 tools and five ready-made workflows (prompts):

| Area | Tools |
|---|---|
| Overview | `get_overview`, `list_projects`, `get_project`, `list_papers`, `get_paper` |
| Upload and import | `upload_paper`, `import_paper`, `import_references`, `search_literature` |
| Read and search | `read_paper_text`, `search_fulltext`, `find_similar_papers`, `get_page_image`, `get_clip_image` |
| Highlight and note | `add_highlights`, `add_drawing`, `add_clip`, `add_note`, `list_annotations`, `update_annotation`, `delete_annotation` |
| Papers | `update_brief`, `compare_papers`, `update_paper`, `update_metadata`, `update_citation_counts`, `reprocess_paper`, `delete_paper` |
| Projects and links | `create_project`, `update_project`, `delete_project`, `move_papers`, `update_notebook`, `suggest_links`, `add_link`, `update_link`, `delete_link`, `arrange_map` |
| Literature gaps | `get_references`, `find_missing_references`, `import_missing_references`, `get_citing_papers` |
| Study | `get_reading_plan`, `get_flashcards`, `add_flashcards`, `update_flashcard`, `delete_flashcard`, `record_flashcard_review` |
| LaTeX | `latex_list_files`, `latex_read_file`, `latex_write_file`, `latex_upload_file`, `latex_rename_file`, `latex_delete_file`, `latex_search`, `latex_compile` |
| Graphics | `create_graphic`, `list_graphics`, `get_graphic`, `update_graphic`, `delete_graphic`, `add_graphic_to_latex` |
| Cite and export | `get_citation`, `get_bibtex`, `export_project_report` |
| Git | `connect_project_repo`, `get_project_repo`, `sync_project_repo`, `disconnect_project_repo` |
| Backups and settings | `create_backup`, `list_backups`, `restore_backup`, `delete_backup`, `set_language` |

Workflows: `work_through_paper`, `write_survey_chapter`, `close_literature_gaps`, `quiz_me`, `project_status`.

**Graphics.** Agents can draw flow charts, trees, timelines, bar, line and scatter charts, tables, method overviews, free SVG and draw.io diagrams. You see them right away under **Graphics**, can keep editing them in draw.io, and use them as figures in LaTeX.

**Seeing the page.** `get_page_image` shows a page with a coordinate grid, so agents can circle, underline and cut out figures in the right place. Only the Git access token has to be entered by hand.

**Uploading.** The server never opens a path that an agent names. `upload_paper` returns a ready-made `curl` command, which the agent runs in its shell with its own permissions. Agents without a shell can send small files directly (base64), or you put the PDFs into the inbox folder. Scripts can use the same address:

```bash
curl -X POST -H 'Content-Type: application/pdf' --data-binary @paper.pdf 'http://localhost:5199/api/upload?name=paper.pdf'
```

**Writing at the same time.** Notebook, briefs, comments and LaTeX files carry a version. If you change something in the app while an agent is working, changes in different places are merged. If both changed the same passage, the agent's text is not saved; it gets the current text and has to try again.

**Deleting.** Papers, projects and backups are only deleted if the agent repeats the exact name. Deleting is final, so keep backups.

## Features

- **Read:** highlighters with five meanings, margin notes, pen, clips of figures and tables, plain text view, focus mode, keyboard shortcuts (`?`).
- **Import:** drag PDFs in, use the inbox folder, a bookmarklet for publisher pages, Zotero, BibTeX, RIS or CSL-JSON. Metadata comes from Crossref and DataCite, and files get readable names.
- **Compare:** a brief per paper, comparison table, citation map, links between papers, missing references.
- **Graphics:** flow charts, trees, timelines, charts and tables, drawn by an agent or in draw.io, ready for LaTeX.
- **Search:** ranked full-text search with word forms and typo tolerance, without an AI model.
- **Write:** LaTeX editor with live PDF, jumps between source and PDF, citation completion from your library; import from Overleaf, Word and Markdown.
- **Study:** questions from your briefs, repeated at growing intervals; reading plan up to the deadline.
- **Export:** Markdown report, BibTeX, CSV, two-way LaTeX sync with GitHub, GitLab and other Git servers.
- **Backups:** automatic every day, 14 are kept; restore in the app.

## Settings

All optional. With Docker, put them in a file named `.env` next to `docker-compose.yml`.

| Variable | Purpose |
|---|---|
| `INBOX` (Docker), `INBOX_DIR` | Inbox folder; subfolder = project |
| `APP_LANG` | `en` or `de` until a language is chosen in the app |
| `BACKUP_KEEP`, `BACKUP_DIR`, `BACKUP_INTERVAL_HOURS` | Number, location and interval of backups |
| `S2_API_KEY`, `UNPAYWALL_EMAIL` | Higher limits at Semantic Scholar, search via Unpaywall |
| `DATA_DIR`, `PORT`, `HOST` | Data folder, port and address without Docker |

With Docker, `BACKUP_DIR` and `BACKUP_INTERVAL_HOURS` must be added to `docker-compose.yml`.

## Privacy and security

Paper Worker is made for one person on one computer. It has **no login**, so do not make the port reachable from the network or the internet. Requests from other websites are rejected.

The app contacts external services only for literature data and downloads (Crossref, DataCite, Semantic Scholar, OpenAlex, arXiv, Unpaywall), for LaTeX packages, for the draw.io editor and for a Git repository you connect. A connected agent sends what it reads to its own provider.

## Development

```bash
npm run dev    # app and server with live reload on http://localhost:5199
npm test
```

The server runs TypeScript directly in Node.js, with SQLite for the data. `server/` holds the API and the MCP tools, `src/` the React app and shared modules. Visible texts are written in German and translated in `src/dictionary.ts`; a test fails if a translation is missing.

## License

[PolyForm Noncommercial 1.0.0](LICENSE). You may use, change and share Paper Worker free of charge for any noncommercial purpose. That includes personal study and research as well as universities, schools, public research and charities. Selling it or using it commercially is not allowed.

The source is open to read, but because of this limit it is not “open source” in the strict sense. Bundled libraries keep their own licenses.
