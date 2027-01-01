# CLAUDE.md – Photo Commander

Schneller Foto-Betrachter und nicht-destruktiver Foto-Manager mit **absolutem Original-Schutz**: Ordner als Raster, Großansicht, Infos, Tagging & Entwicklungs-Varianten über offene JSON-Seitendateien, Live-WebGL2-Editor mit geordneter Aktionskette, Presets/Batch-Entwicklung, Multi-Format-Export und MCP-Schnittstelle. **Ein Kern, drei Hüllen**: Tauri-2-App (macOS, Windows, Linux), axum-Server für Docker/Unraid und MCP-Server `photo-commander-mcp`; eine Angular-Oberfläche für Desktop und Web.
Autor: Marc Kronberg · https://github.com/krocon/photo-commander · MIT

Nachschlagen: Entscheidungen `docs/architecture.md` (`A1–A70`), `prompts/001-mvp.design.md` (`E1–E20`), `prompts/002-lightroom-evolution.design.md` (`A46–A62`, `E21–E34`), `prompts/009-masks-and-portrait.design.md` (`A63–A70`, `E35–E40`) und `prompts/010-portrait-retouch.design.md` (`A71–A78`, `E41–E46`); im Code stehen nur die Kürzel. Betrieb `docs/server.md`, `docs/unraid.md`, `docs/mcp.md`, Release `docs/release.md`.

## Verbindliche Projektregeln

### Sicherheit & Original-Schutz

- **Originale sind absolut unveränderlich (`A46`, `E33`):** Keine Original-Fotodatei wird jemals geändert, überschrieben, umbenannt oder gelöscht. Schreiben im Foto-Ordner ist statisch (geprüft durch `write_guard.rs` über `src/`, `server/src/` und `mcp/src/`) ausschließlich über `sidecar_store.rs` (`.photo-commander.json`, `<foto>.json`, `<foto>.<nn>.json`; atomar via `fs_atomic::write_atomic` mit Ordner-Mutex, Symlinks und Foto-Endungen hart abgewiesen, `A51`) und `export_writer.rs` (mit `would_overwrite_original`-Schutz auch über Symlinks und Groß-/Kleinschreibung) erlaubt. Einstellungen, Presets (`presets.rs`) und Cache liegen ausschließlich im App-Ordner (Docker: `/config`), der sich nie mit Foto-Wurzeln überschneiden darf (`A38`).
- **Fail Closed & Read-Only-Standard (`A47`, `A60`):** Im Server (`PC_WRITABLE=false`) und im MCP-Server (`--writable` aus) sind alle Schreibbefehle standardmäßig gesperrt (`403 read_only`, in MCP aus `tools/list` ausgeblendet). Alle Pfadzugriffe laufen über `LinkGuard` (`A7`, `A8`) und `PhotoFile::open` (erst öffnen, dann Ziel prüfen).
- **Keine Dateipfade in URLs (`A13–A15`, `A49`):** Bilder gibt es nur über `<scan>.<itemId>.<größe>` für Einträge aus der `PhotoRegistry`. Pfade sind im Frontend undurchsichtig: nicht zerlegen, nicht zusammensetzen, nicht normalisieren.
- **Fremde Daten & Dateien sind feindlich (`A16`, `A17`):**
  - Dateinamen nur per `textContent`, nie `innerHTML`; nie ins Server- oder MCP-Log (MCP schreibt Logs ausschließlich nach `stderr`).
  - Bilddateien und Sidecars strikt validieren: Magic Bytes, Größengrenzen (≤ 16 384 px/Seite, ≤ 100 MP, ≤ 256 MiB; Sidecars ≤ 4 MiB), `catch_unwind`, endliche Zahlen, gemeinsames Speicherbudget (`Budget`). Keine privaten Fotos im Repo.

### Architektur, Rust-Kern & Sidecars

- **Ein Kern, drei Hüllen (`A2`, `A3`, `A59`):** Geschäftslogik gehört ausschließlich in `pc_lib` (`app.rs` / `AppCore` und reine Module). `commands.rs`, `server/src/api.rs` und `mcp/src/tools.rs` übersetzen nur. `server/` und `mcp/` nutzen `pc_lib` ohne `desktop`-Feature (kein Tauri/WebKit/GTK).
- **Reines Rust ohne C/C++ & ohne externe Programme (`A41`, `Dockerfile`):** Keine externen CLI-Programme (`exiftool`, `ffmpeg`, `imagemagick` etc.) und keine C/C++-Build-Abhängigkeiten im Container. `src-tauri/vendor/craft` nie von Hand ändern, nur über `pnpm vendor:craft` (`src-tauri/vendor/craft/SOURCE.md`). Neue Abhängigkeiten nur wenn nötig und immer mit `pnpm notices` (`THIRD-PARTY-NOTICES.txt`) abgleichen.
- **Commands, Ströme & Fehler (`A4`, `A5`):** Commands sind `async fn` + `spawn_blocking` (geprüft durch `commands::command_rules`); laufende Ströme unterstützen Abbruch (`AbortSignal` / `cancel_stream`). Fehler immer als `FsError { code, message, path }`.
- **DTO-Synchronität:** Änderungen an `src-tauri/src/model.rs` und `src-tauri/src/error.rs` immer zeitgleich in `src/app/core/**.models.ts` bzw. `src/app/core/errors/fs-error*.ts` samt Unit-Test.
- **Sidecars, NAS-Performance & Forward-Compat (`A48`, `A50`, `A51`, `A61–A63`):**
  - Offene JSON-Schemas (Draft 2020-12) unter `docs/schemas/*-v1.schema.json`, pretty-printed (2 Leerzeichen, deterministische Schlüssel, abschließendes `\n`).
  - Unbekannte Felder und `EditOp`-Typen beim Roundtrip unverändert erhalten und beim Rendern überspringen. Neue lokale/maskierte Operationen müssen ein eigener `op`-Typ sein (z. B. `masked`), niemals ein optionales Zusatzfeld an bestehenden Ops (sonst wenden ältere Versionen sie fälschlich global an, `A63`).
  - Hybrid-Sync zwischen `.photo-commander.json` und `<foto>.json` über UTC-`updatedAt`; leere Einträge/Basis-Sidecars aufräumen (`A61`). Keine unnötigen Syscalls beim NAS-Scan (`read_dir` + Scan-Cache, `A62`).
- **Bild-Pipeline & Pixelparität (`A20`, `A21`, `A52–A55`, `A57`):**
  - Orientierung genau einmal anwenden; ICC-Profile erhalten; RAW-Bearbeitung in linearem `f32` (`WorkingImage`) mit Lichter-Headroom `> 1.0`.
  - Geordnete Aktionskette (`ops[]`): Jede Op (auch mittendrin) lässt sich ohne Bruch löschen, deaktivieren oder verschieben.
  - Jede Bildoperation muss in Rust (`src-tauri/src/image/edit/`), WebGL2 (`gl-pipeline.ts`, GLSL ES 3.00 Float-Literale immer über `glslFloat()`) und Canvas2D (`canvas-pipeline.ts` / `edit-math.ts`) mit maximal `≤ 1/255` Abweichung gegen `tests/edit-vectors.json` übereinstimmen (`A54`).

### Frontend (Angular 22), UI, i18n & Tastatur

- **Angular:** Zoneless, Signals, `OnPush`, Standalone, `inject()`; Zustand in Root-Stores (`LibraryStore`, `PhotosStore`, `ViewerStore`, `EditorStore`, `EditClipboardStore`, `LayoutStore`, `SettingsStore`). Der Cursor ist ein Schlüssel im `PhotosStore` (`A30`): Raster und Großansicht folgen ihm. `PhotoEntry`-Objekte behalten ihre Identität (Tags/Edit-Metadaten liegen daneben in Maps), sonst zeichnet die GuiExpert-Table Kacheln neu.
- **Transport-Grenze (`A5`):** `invoke()` und `Channel` nur in `core/backend/call.ts`, `fetch()` nur in `core/backend/http.ts`; Stores und Komponenten kennen nur `*Api`-Fassaden (jede Fassade/Methode erhält passende Fakes in `src/testing/`).
- **Design-Tokens, Texte & Tastatur (`A33`, `A34`):**
  - Farben, Schriften und Abstände nur als Token in `src/styles.css`, jedes neue Token in jedem Schema (`dark`, `light`; WCAG-AA-Kontrast-Spec muss grün bleiben).
  - Jeder sichtbare Text steht in `*-texts.ts` + `*-texts.de.ts` (EN + DE).
  - Jede Funktion ist eine Aktion im `action-catalog.ts` (+ `.de.ts`) und konfliktfrei per Tastatur (`keymap.base.json`, `keymap.spec.ts`) erreichbar; neue Modi sauber in die `Esc`-Kette (`esc-step.ts`) einordnen.
- **Code-Stil:** Kommentare im Code englisch und knapp; Architektur-/Design-Verweise als Kürzel (`A17`, `E29`).

### Qualität, Versionierung & Git

- **Qualitäts-Gate:** Vor Abschluss jeder Änderung muss `pnpm check` vollständig grün laufen (Frontend-Format/Lint/Tests/Build, Rust-Format/Clippy/Server-Clippy/Tests, `version:check`, `scripts:test`, `notices:check`).
- **Versionierung:** Bei Versions- oder Crate-Änderungen `scripts/version.mjs` mitführen (`package.json`, `src-tauri/Cargo.toml`, `server/`, `mcp/`, `tauri.conf.json`).
- **Promo-Seite:** Nach jeder Änderung an `site/` die Seite nach `../astro-krocon-de/public/products/photo-commander` abgleichen (Befehl unten); nur dieser eine Ordner, im Astro-Repo nichts committen oder pushen.
- **Git:** Conventional Commits; Push nur nach ausdrücklicher Freigabe, nie `--force`.

## Befehle (pnpm 10, Node ≥ 22.22.3, Rust ≥ 1.95)

| Zweck | Befehl |
|---|---|
| App starten | `pnpm tauri dev` (Dev-Server auf Port 1440) |
| Alles prüfen | `pnpm check` |
| Frontend | `pnpm test`, `pnpm lint`, `pnpm format`, `pnpm build` |
| Rust | `pnpm rust:test`, `pnpm rust:lint`, `pnpm rust:server` (Kern, Server & MCP ohne `desktop`), `pnpm rust:fmt` |
| Server bauen | `pnpm server:build` → `src-tauri/target/release/photo-commander-server` |
| MCP bauen | `pnpm mcp:build` → `src-tauri/target/release/photo-commander-mcp` |
| Container | `docker build -t photo-commander:dev .`, dann `docker/smoke-test.sh photo-commander:dev` |
| Lizenzhinweise | `pnpm notices` nach jeder Änderung an Abhängigkeiten |
| Promo-Seite abgleichen | `rsync -a --delete --exclude README.md --exclude tools --exclude .DS_Store site/ ../astro-krocon-de/public/products/photo-commander/` |

## Aufbau

```
src/app/app.*            Raster aus Leisten, Baum, Kacheln, Inspector; Großansicht liegt darüber (A31)
src/app/core/            backend (Transport), actions (Katalog, Keymaps, Dispatcher), settings, i18n, theme, library, photos, sidecar
src/app/features/        shell, library, photos, grid, inspector, viewer, editor, export, menus, help, settings
src/app/shared/          Dialog, Icons, Meldungen, Aktionsknopf
src/testing/             Attrappen aller Fassaden, `fakes()` und `openWith()` in setup.ts
src-tauri/src/           Kern `pc_lib` (inkl. `sidecar_store.rs`, `presets.rs`, `export_hub.rs`, `export_writer.rs`, `write_guard.rs`) und die Tauri-Hülle (Feature `desktop`)
src-tauri/src/image/     Decoder, RAW-Entwicklung, Bearbeitungspipeline (`edit/`), Pools, Disk-Cache, EXIF
src-tauri/server/        HTTP-Hülle (`photo-commander-server`, Feature `desktop` aus; optional `PC_MCP_ENABLED=true` → `POST /mcp`)
src-tauri/mcp/           MCP-Hülle (`photo-commander-mcp`, Feature `desktop` aus; `stdio` + optional `--http`)
src-tauri/vendor/craft/  Kopie der Decoder aus storytold/craft-libs
prompts/                 Design-Specs, Umsetzungspläne & Meilenstein-Prompts (`001`–`009`)
tests/edit-vectors.json  Geteilte Golden-Vektoren für Pixelparität Rust ↔ WebGL2/TS (A54)
site/                    Werbeseite für krocon.de, statisch, ohne Build (site/README.md)
```
