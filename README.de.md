# Paper Worker

Wissenschaftliche Papers lesen wie auf Papier – markieren, an den Rand schreiben, zitieren, vergleichen, lernen – und daraus ein Survey schreiben.
Alles bleibt auf deinem Rechner, und Agenten wie Claude Code, Codex oder Cursor können die ganze Anwendung bedienen.

[English version](README.md)

## Starten

Mit Docker (die LaTeX-Engine ist enthalten):

```bash
git clone https://github.com/Saboq/paper-worker.git
cd paper-worker
docker compose up -d --build
```

Dann <http://localhost:5199> öffnen. Deine Daten liegen im Docker-Volume `paper-worker-data` und überstehen Updates.
`docker compose down` stoppt die App und behält die Daten; `docker compose down -v` löscht sie.

Ohne Docker brauchst du Node.js ab Version 24:

```bash
npm install && npm run build && npm start
```

Die Daten liegen dann in `./data`. Zum Kompilieren von LaTeX zusätzlich [Tectonic](https://tectonic-typesetting.github.io) oder TeX Live installieren.

Unter **Einstellungen** wechselst du zwischen Deutsch und Englisch. Zitate, Berichte, LaTeX-Vorlagen und Antworten an Agenten richten sich danach.

## Agenten verbinden

Die App muss laufen. Dieselben Zeilen stehen in der App unter **Agenten verbinden**.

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

Danach einfach fragen, zum Beispiel:

- „Lade alle PDFs aus `~/Downloads/survey` in ein neues Projekt namens Privacy.“
- „Arbeite die drei ungelesenen Papers durch: Steckbriefe ausfüllen und Kernaussagen markieren.“
- „Welche Werke zitieren meine Papers, die mir noch fehlen? Importiere die fünf wichtigsten.“
- „Zeichne die Methode dieses Papers als Ablauf und kreise das wichtigste Ergebnis auf Seite 8 ein.“
- „Schreibe das Kapitel zur Evaluation in LaTeX, jede Aussage mit Seitenzahl, und kompiliere es.“

### Was Agenten können

74 Werkzeuge und fünf fertige Abläufe (Prompts):

| Bereich | Werkzeuge |
|---|---|
| Überblick | `get_overview`, `list_projects`, `get_project`, `list_papers`, `get_paper` |
| Hochladen und importieren | `upload_paper`, `import_paper`, `import_references`, `search_literature` |
| Lesen und suchen | `read_paper_text`, `search_fulltext`, `find_similar_papers`, `get_page_image`, `get_clip_image` |
| Markieren und notieren | `add_highlights`, `add_drawing`, `add_clip`, `add_note`, `list_annotations`, `update_annotation`, `delete_annotation` |
| Papers | `update_brief`, `compare_papers`, `update_paper`, `update_metadata`, `update_citation_counts`, `reprocess_paper`, `delete_paper` |
| Projekte und Bezüge | `create_project`, `update_project`, `delete_project`, `move_papers`, `update_notebook`, `suggest_links`, `add_link`, `update_link`, `delete_link`, `arrange_map` |
| Literaturlücken | `get_references`, `find_missing_references`, `import_missing_references`, `get_citing_papers` |
| Lernen | `get_reading_plan`, `get_flashcards`, `add_flashcards`, `update_flashcard`, `delete_flashcard`, `record_flashcard_review` |
| LaTeX | `latex_list_files`, `latex_read_file`, `latex_write_file`, `latex_upload_file`, `latex_rename_file`, `latex_delete_file`, `latex_search`, `latex_compile` |
| Grafiken | `create_graphic`, `list_graphics`, `get_graphic`, `update_graphic`, `delete_graphic`, `add_graphic_to_latex` |
| Zitieren und exportieren | `get_citation`, `get_bibtex`, `export_project_report` |
| Git | `connect_project_repo`, `get_project_repo`, `sync_project_repo`, `disconnect_project_repo` |
| Backups und Einstellungen | `create_backup`, `list_backups`, `restore_backup`, `delete_backup`, `set_language` |

Abläufe: `work_through_paper`, `write_survey_chapter`, `close_literature_gaps`, `quiz_me`, `project_status`.

**Grafiken.** Agenten zeichnen Abläufe, Bäume, Zeitstrahlen, Balken-, Linien- und Punktdiagramme, Tabellen, Methodenübersichten, freies SVG und draw.io-Diagramme. Du siehst sie sofort unter **Grafiken**, kannst sie in draw.io weiterbearbeiten und als Abbildung in LaTeX übernehmen.

**Seiten sehen.** `get_page_image` zeigt eine Seite mit Koordinatengitter, damit Agenten an der richtigen Stelle einkreisen, unterstreichen und Abbildungen ausschneiden. Nur das Git-Zugangstoken trägst du selbst ein.

**Hochladen.** Der Server öffnet nie selbst einen Pfad, den ein Agent nennt. `upload_paper` liefert einen fertigen `curl`-Befehl, den der Agent mit seinen eigenen Rechten in der Shell ausführt. Agenten ohne Shell schicken kleine Dateien direkt (base64), oder du legst die PDFs in den Eingangsordner. Skripte können dieselbe Adresse nutzen:

```bash
curl -X POST -H 'Content-Type: application/pdf' --data-binary @paper.pdf 'http://localhost:5199/api/upload?name=paper.pdf'
```

**Gleichzeitig schreiben.** Notizbuch, Steckbriefe, Kommentare und LaTeX-Dateien tragen eine Version. Änderst du etwas in der App, während ein Agent arbeitet, werden Änderungen an verschiedenen Stellen zusammengeführt. Habt ihr dieselbe Stelle geändert, wird der Text des Agenten nicht gespeichert; er bekommt den aktuellen Stand und muss es noch einmal versuchen.

**Löschen.** Papers, Projekte und Backups werden nur gelöscht, wenn der Agent den genauen Namen wiederholt. Löschen ist endgültig, also Backups behalten.

## Funktionen

- **Lesen:** Textmarker mit fünf Bedeutungen, Randnotizen, Stift, Ausschnitte von Abbildungen und Tabellen, Textansicht, Fokusmodus, Tastenkürzel (`?`).
- **Importieren:** PDFs hineinziehen, Eingangsordner, Lesezeichen für Verlagsseiten, Zotero, BibTeX, RIS oder CSL-JSON. Metadaten kommen von Crossref und DataCite, Dateien bekommen lesbare Namen.
- **Vergleichen:** Steckbrief je Paper, Vergleichstabelle, Zitationskarte, Bezüge zwischen Papers, fehlende Literatur.
- **Grafiken:** Abläufe, Bäume, Zeitstrahlen, Diagramme und Tabellen, vom Agenten oder in draw.io gezeichnet, fertig für LaTeX.
- **Suchen:** Volltextsuche nach Relevanz mit Wortformen und Tippfehler-Toleranz, ohne KI-Modell.
- **Schreiben:** LaTeX-Editor mit PDF-Vorschau, Sprung zwischen Quelltext und PDF, Zitate aus deiner Bibliothek; Übernahme aus Overleaf, Word und Markdown.
- **Lernen:** Fragen aus deinen Steckbriefen in wachsenden Abständen; Leseplan bis zur Abgabe.
- **Exportieren:** Markdown-Bericht, BibTeX, CSV, LaTeX-Abgleich in beide Richtungen mit GitHub, GitLab und anderen Git-Servern.
- **Backups:** täglich automatisch, 14 werden behalten; Wiederherstellung in der App.

## Einstellungen

Alle freiwillig. Mit Docker in eine Datei `.env` neben `docker-compose.yml` schreiben.

| Variable | Zweck |
|---|---|
| `INBOX` (Docker), `INBOX_DIR` | Eingangsordner; Unterordner = Projekt |
| `APP_LANG` | `de` oder `en`, bis in der App eine Sprache gewählt ist |
| `BACKUP_KEEP`, `BACKUP_DIR`, `BACKUP_INTERVAL_HOURS` | Anzahl, Ort und Abstand der Backups |
| `S2_API_KEY`, `UNPAYWALL_EMAIL` | höhere Limits bei Semantic Scholar, Suche über Unpaywall |
| `DATA_DIR`, `PORT`, `HOST` | Datenordner, Port und Adresse ohne Docker |

`BACKUP_DIR` und `BACKUP_INTERVAL_HOURS` müssen mit Docker in `docker-compose.yml` ergänzt werden.

## Datenschutz und Sicherheit

Paper Worker ist für eine Person an einem Rechner gemacht. Es gibt **keine Anmeldung**, mach den Port also nicht aus dem Netzwerk oder Internet erreichbar. Anfragen fremder Webseiten werden abgewiesen.

Externe Dienste nutzt die App nur für Literaturdaten und Downloads (Crossref, DataCite, Semantic Scholar, OpenAlex, arXiv, Unpaywall), für LaTeX-Pakete, für den draw.io-Editor und für ein Git-Repository, das du verbindest. Ein verbundener Agent schickt, was er liest, an seinen eigenen Anbieter.

## Entwicklung

```bash
npm run dev    # App und Server mit Live-Reload auf http://localhost:5199
npm test
```

Der Server führt TypeScript direkt in Node.js aus, die Daten liegen in SQLite. `server/` enthält die API und die MCP-Werkzeuge, `src/` die React-App und gemeinsame Module. Sichtbare Texte sind deutsch geschrieben und in `src/dictionary.ts` übersetzt; ein Test schlägt fehl, wenn eine Übersetzung fehlt.

## Lizenz

[PolyForm Noncommercial 1.0.0](LICENSE). Du darfst Paper Worker für jeden nichtkommerziellen Zweck kostenlos nutzen, ändern und weitergeben. Dazu zählen eigenes Lernen und Forschen ebenso wie Hochschulen, Schulen, öffentliche Forschung und gemeinnützige Einrichtungen. Verkauf und kommerzielle Nutzung sind nicht erlaubt.

Der Quelltext ist offen einsehbar, wegen dieser Einschränkung aber kein „Open Source“ im strengen Sinn. Mitgelieferte Bibliotheken behalten ihre eigenen Lizenzen.
