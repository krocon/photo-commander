# Prompt 008 (M6): MCP-Schnittstelle (`photo-commander-mcp`)

> **Meilenstein 6** aus [`002-lightroom-evolution.plan.md`](002-lightroom-evolution.plan.md).
> **Voraussetzung:** M1–M5 (`003`–`007`) sind abgeschlossen und auf `main`.
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `docs/architecture.md` (`A2`, `A3`, `A7`, `A8`, `A17`, `A38`, `A46–A62`)
> - `prompts/002-lightroom-evolution.design.md` (`A59`, `A60`, §7)
> - Bestandscode: `src-tauri/Cargo.toml`, `src-tauri/src/{app,model,error,sidecar,sidecar_store,presets,export_hub,write_guard}.rs`, `src-tauri/server/src/{main,config,server,guard,api}.rs`, `package.json`, `Dockerfile`.

---

## 1. Ziel

Erstelle die offene, sichere **MCP-Schnittstelle** (Model Context Protocol) für Photo Commander als eigenen Rust-Workspace-Crate `src-tauri/mcp/` (Binary `photo-commander-mcp`), direkt auf `pc_lib` ohne Tauri/WebKit – plus optionale Integration in `photo-commander-server` (`PC_MCP_ENABLED=true`). Damit können lokale und entfernte KI-Agenten (z. B. Claude Desktop, Antigravity, Cursor) Fotosammlungen sichten, Vorschauen visuell auswerten, taggen, nicht-destruktive Varianten entwickeln und Exporte anstoßen – unter exakt denselben Sicherheits- und Original-Schutz-Garantien wie die App.

---

## 2. Anforderungen im Detail

### 2.1 Crate-Aufbau & Transport (`A59`)

1. **Workspace-Mitglied `src-tauri/mcp/`:**
   - In `src-tauri/Cargo.toml`: `members = ["server", "mcp"]`.
   - `src-tauri/mcp/Cargo.toml`:
     - Binary-Name: `photo-commander-mcp`, Lizenz `MIT`, Edition `2024`, Version synchron mit `scripts/version.mjs`!
     - Hängt von `pc_lib` (`path = ".."`, `default-features = false`) ab — garantiert null WebKit/GTK/Tauri!
     - Prüfe minimale, saubere Dependencies (reines JSON-RPC 2.0 über `serde_json` + `tokio` ist in ~300 Zeilen wartungsarm, prüfbar und ohne schwere SDK-Abhängigkeiten; alternativ nur ein schlankes, etabliertes MIT/Apache-2.0-Crate).
   - `package.json`: Skripte aktualisieren (`rust:fmt`, `rust:lint`, `rust:test` decken `photo-commander-mcp` mit ab; neues Skript `mcp:build`: `cargo build --manifest-path src-tauri/Cargo.toml -p photo-commander-mcp --release`).
   - `scripts/version.mjs` prüfen/anpassen, sodass `src-tauri/mcp/Cargo.toml` bei `version:check` & `version:set` mitgezogen wird!
2. **Transports (MCP-Protokoll `2025-03-26`):**
   - **Standard (`--transport stdio`):** liest newline-delimited JSON-RPC 2.0 von `stdin`, schreibt Antworten nach `stdout`, Logs/Fehler ausschließlich nach `stderr` (niemals Dateinamen ins Log!).
   - **Optional (`--http <ip:port>`):** Streamable HTTP (`POST /mcp`, akzeptiert `application/json`, prüft Host/Origin strikt auf Loopback/erlaubte Hosts wie `guard.rs`).
   - **Optional im `photo-commander-server`:** Umgebungsvariable `PC_MCP_ENABLED` (`true`/`false`, Default `false`). Wenn `true`, wird dieselbe MCP-Handler-Logik unter `POST /mcp` hinter dem bestehenden `guard.rs` (Passwort, Host-Check, Origin-Check) und mit demselben `AppCore` (`PC_WRITABLE`) eingehängt!

### 2.2 CLI & Sicherheits-Invarianten (`A60`)

1. **CLI-Argumente & Umgebungsvariablen (Fail Closed):**
   - `--roots <pfad1>[:<pfad2>]` oder `PC_PHOTOS_ROOTS`: **Pflicht** (sonst Abbruch mit Exit-Code ≠ 0 und klarer Hilfe auf `stderr`). Keine relativen Pfade, kein `..`.
   - `--config-dir <pfad>` oder `PC_CONFIG_DIR` (Fallback: plattformspezifischer App-Config-Ordner von Photo Commander, geprüft gegen Überlappung mit `--roots` wie `A38`!).
   - `--cache-dir <pfad>` oder `PC_CACHE_DIR` (Fallback: App-Cache-Ordner, geprüft gegen Überlappung mit `--roots`!).
   - `--writable` oder `PC_WRITABLE=true`: Standard **`false`** (Read-Only!).
   - `--help` / `--version`.
2. **Schutzregeln:**
   - Alle Datei- und Ordnerzugriffe laufen ausschließlich über `AppCore` (`LinkGuard`, `PhotoRegistry`, `sidecar_store`, `export_writer`, `Budget`).
   - Im Read-Only-Modus werden schreibende Tools entweder gar nicht erst beworben oder liefern einen klaren MCP-Tool-Fehler (`isError: true`, Code `read_only`) — **besser:** im `tools/list` klar annotieren (`annotations: { readOnlyHint, destructiveHint: false, idempotentHint }`) und schreibende Tools im Read-Only-Modus ausblenden UND serverseitig hart mit `read_only` abweisen!
   - Originale sind niemals veränderbar oder löschbar; `write_guard.rs` prüft ab sofort auch `mcp/src/` (kein einziger direkter schreibender `fs`-Aufruf in `mcp/src/`!).
   - Keine Pfad-Leaks oder Stack-Traces in Fehlermeldungen; sensible Dateinamen nie ins Log.

### 2.3 MCP-Tools & Resources (vollständige Spezifikation)

Jedes Tool hat ein präzises JSON Schema (`inputSchema`), klare Beschreibungen und deterministische strukturierte JSON-Rückgaben (zusätzlich zur Text-Repräsentation):

1. **Lesende Tools (immer verfügbar):**
   - `list_roots` → `{ writable, roots: [{ path, name }] }`
   - `list_folders` (`path?: string`) → Unterordner mit bekannten Fotozahlen
   - `list_photos` (`folder: string`, `recursive?: bool`, `minRating?: 0..5`, `maxRating?: 0..5`, `colors?: ColorLabel[]`, `rejected?: 'all' | 'hide' | 'only'`, `format?: 'all' | 'jpeg' | 'raw' | 'other'`, `hasEdits?: bool`, `variants?: 'all' | 'originalsOnly' | 'variantsOnly'`, `query?: string`, `limit?: 1..500` (Default `100`), `offset?: number`)
     - Führt Scan über `AppCore` aus (nutzt Scan-Cache!) und liefert `{ scanId, total, returned, offset, photos: [{ id, sourceId, variant, variantLabel, name, rel, format, size, modifiedMs, tags, opCount, editHash }] }`.
   - `get_photo_info` (`scanId`, `photoId`) → EXIF, Pixelmaße, `preview`-Größe, aktuelle `tags`, alle Geschwister-Varianten desselben Originals, Anzahl & Liste der `ops`.
   - `get_photo_preview` (`scanId`, `photoId`, `size?: 256 | 512 | 1024` (Default `512`), `unedited?: bool` (Default `false`))
     - Rendert über `AppCore::serve_image` (nutzt Disk-Cache & Speicherbudget!), liefert das JPEG als MCP `ImageContent` (`type: "image"`, `mimeType: "image/jpeg"`, Base64-Daten) plus kompaktem Metadaten-Textblock. Perfekt für Vision-LLMs!
   - `get_edit_ops` (`scanId`, `photoId`) → vollständige `PhotoSidecar` (`ops`, `tags`, `editHash`, `label`).
2. **Schreibende Tools (nur bei `--writable` / `PC_WRITABLE=true`):**
   - `set_photo_tags` (`scanId`, `photoIds: string[]`, `rating?: 0..5`, `color?: ColorLabel | null`, `rejected?: bool`) → aktualisierte `ItemState[]`.
   - `update_edit_ops` (`scanId`, `photoId`, `action`:
     - `{ kind: "append", op, params, label? }`
     - `{ kind: "update", id, params?, enabled?, label? }`
     - `{ kind: "delete", id }` *(Löschen mittendrin in der Aktionskette!)*
     - `{ kind: "reorder", orderedIds: string[] }`
     - `{ kind: "replaceAll", ops: EditOp[] }`
     - `{ kind: "reset" }`)
     → liefert die validierte, gespeicherte `PhotoSidecar` inkl. neuem `editHash`.
   - `create_variant` (`scanId`, `sourcePhotoId`, `fromPhotoId?: string`, `label?: string`, `ops?: EditOpTemplate[]`) → `{ entry, state }`.
   - `delete_variant` (`scanId`, `photoId`) → löscht nur `.nn.json`-Variante (niemals Original!).
   - `batch_apply_ops` (`scanId`, `photoIds: string[]`, `ops?: EditOpTemplate[]`, `preset?: string`, `mode?: 'append' | 'replaceTypes' | 'replaceAll'`) → aktualisierte `ItemState[]`.
   - `export_photos` (`scanId`, `photoIds: string[]`, `format?: 'jpeg' | 'png' | 'webp' | 'tiff'`, `quality?: 60..100`, `maxSide?: number | null`, `colorSpace?: 'srgb' | 'displayP3' | 'original'`, `keepExif?: bool`, `subfolder?: string` (Default `"jpg-out"`), `conflict?: 'unique' | 'skip' | 'overwrite'`, `excludeRejected?: bool` (Default `true`))
     → läuft synchron bis zum Abschluss des Batches (mit Sicherheitslimit, z. B. max. 500 Fotos pro Aufruf) und liefert `{ written, skipped, failed, outputs: [...], durationMs }`.
3. **MCP Resources (`resources/list` & `resources/read`):**
   - `photocommander://schemas/sidecar-v1` → eingebettetes `docs/schemas/sidecar-v1.schema.json` (`include_str!`)
   - `photocommander://schemas/folder-index-v1` → eingebettetes `docs/schemas/folder-index-v1.schema.json`
   - `photocommander://presets` → aktuelle JSON-Liste aus `AppCore::list_presets()`

### 2.4 Dokumentation & Entwickler-Ergonomie

- **`docs/mcp.md`** (Englisch) und **`docs/mcp-de.md`** (Deutsch):
  - Bauanleitung (`pnpm mcp:build`), CLI-Flags, Sicherheitsmodell (Read-Only vs. Writable, Original-Schutz).
  - Kopierfertige Konfigurationen für Claude Desktop, Antigravity, Cursor und Docker/Server (`/mcp`).
  - Praxisbeispiele (Prompts zum Aussortieren unscharfer Bilder, Anlegen einer S/W-Variante, Batch-Export).
- `README.md`, `README-de.md`, `CLAUDE.md` und `docs/architecture.md` um MCP (`A59–A60`) ergänzen.
- `pnpm notices` ausführen, falls neue Abhängigkeiten hinzugekommen sind.

---

## 3. Pflicht-Tests & Akzeptanzkriterien

1. **MCP-Protokoll & Integration (`src-tauri/mcp/`):**
   - In-Process-JSON-RPC-Test-Harness (über Duplex-Streams / `BufReader`+`BufWriter` ohne echte Prozesse):
     - Handshake `initialize` → `notifications/initialized` → `tools/list` → `resources/list` → `resources/read`.
     - Read-Only-Modus (Default): schreibende Tools nicht gelistet und direkte Aufrufe hart mit `read_only` abgelehnt; `list_roots`, `list_photos` (mit Filtern), `get_photo_info`, `get_photo_preview` (liefert valides Base64-JPEG!) funktionieren.
     - Writable-Modus: vollständiger End-to-End-Durchlauf:
       1. `list_photos`
       2. `set_photo_tags` (Sterne, Farbe, Rejected)
       3. `create_variant` (`.01.json`)
       4. `update_edit_ops`: 3 Ops anhängen (`exposure`, `contrast`, `crop`), dann **`contrast` mitten in der Kette löschen (`delete`)** → prüfen, dass JSON sauber ist und `get_photo_preview` das veränderte Bild liefert!
       5. `batch_apply_ops`
       6. `export_photos` in Unterordner `jpg-out` → Ausgabedatei prüfen, Originaldatei bit-identisch!
       7. `delete_variant` auf `.01.json` klappt; `delete_variant` auf Original schlägt fehl!
     - Sicherheits-Tests: Pfad außerhalb `--roots`, `..`-Traversal, Symlink nach außen, überlappende `--config-dir`/`--roots` → alle abgelehnt.
2. **Server `/mcp`-Route (falls `PC_MCP_ENABLED=true`):**
   - Default `PC_MCP_ENABLED=false` → `/mcp` antwortet 404.
   - `PC_MCP_ENABLED=true` → geschützt durch Passwort & Host/Origin-Guard, respektiert `PC_WRITABLE`.
3. **`write_guard.rs`:** bestätigt, dass `mcp/src/` keine direkten schreibenden `fs`-Aufrufe enthält.
4. **Abschluss-Gate:** `pnpm check` (inkl. `photo-commander-mcp` in `rust:fmt`, `rust:lint`, `rust:test` und `notices:check`) komplett grün; Conventional Commit (z. B. `feat(mcp): add photo-commander-mcp server on pc_lib`). Kein `git push`.
