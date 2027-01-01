# Umsetzungsplan 002: Ausbau zum Lightroom-Ersatz

> **Design-Spec:** [`002-lightroom-evolution.design.md`](002-lightroom-evolution.design.md) (`A46–A62`, `E21–E34`).
> **Bestehende Basis:** Photo Commander `v1.2.0` (`docs/architecture.md`, `CLAUDE.md`).
> Jeder Meilenstein hat seinen eigenen, direkt ausführbaren Prompt (`003`–`008`), liefert ein nutzbares Inkrement und schließt mit grünem `pnpm check` + Conventional Commit ab.

---

## 1. Meilensteine & Abhängigkeiten

```mermaid
flowchart LR
  M1["003: Sidecars, Original-Schutz & Tagging"] --> M2["004: Varianten & Mehrfachauswahl"]
  M1 --> M3["005: Rust Edit-Engine & Pipeline"]
  M2 --> M4["006: Editor-UI, WebGL2 & Aktionskette"]
  M3 --> M4
  M2 --> M5["007: Export & Multi-Entwickeln"]
  M4 --> M5
  M5 --> M6["008: MCP-Server (photo-commander-mcp)"]
```

| # | Prompt | Inhalt | Nutzbares Ergebnis | Gate |
|---|---|---|---|---|
| **M1** | [`003-sidecars-and-tagging.prompt.md`](003-sidecars-and-tagging.prompt.md) | `write_guard.rs`, `PC_WRITABLE`, `Capabilities`, `.photo-commander.json` + Hybrid-Sync, JSON-Schemas, Tagging-Commands, Lightroom-Kürzel (`0–5`, `6–9`, `X`), Raster-Overlays, Filterleiste, Inspector-Tagging | Fotos sofort bewerten, farblich markieren, „zum Löschen“ flaggen & filtern – blitzschnell am NAS | `pnpm check` grün, Commit |
| **M2** | [`004-variants-and-multiselect.prompt.md`](004-variants-and-multiselect.prompt.md) | Varianten-Sidecars (`.01.json`, `.02.json`), `variant_id` in Registry/URLs, `create/rename/delete_variant`, Kacheln + Stapel-Modus (`V`), Mehrfachauswahl (`Click`, `Shift`, `Mod`, `Mod+A`) + Batch-Tagging | Mehrere Entwicklungen pro Original anlegen/verwalten & viele Fotos gleichzeitig auswählen/taggen | `pnpm check` grün, Commit |
| **M3** | [`005-edit-engine-and-pipeline.prompt.md`](005-edit-engine-and-pipeline.prompt.md) | Linear-`f32`-Ausbau von `develop.rs`, `image/edit/` für alle 16 Ops, Löschen/Deaktivieren/Umsortieren mittendrin, Golden-Testvektoren (`tests/edit-vectors.json`), `ImageService`-Integration mit `editHash`, `get/save_sidecar` | Vollständige, pixelgenaue nicht-destruktive Entwicklungspipeline in Rust inkl. Thumbnails & RAW-Headroom | `pnpm check` grün, Commit |
| **M4** | [`006-edit-ui-and-action-chain.prompt.md`](006-edit-ui-and-action-chain.prompt.md) | WebGL2-Live-Shader (+ Canvas2D-Fallback) gegen Golden-Vektoren, Editor-Panel (`E`), Regler, interaktive Farbkurven, Zuschnitt/Begradigen (`C`), Vorher/Nachher (`\`), **Aktionskette-Panel** (Löschen mittendrin, Toggle, Reorder, Undo/Redo), Live-Histogramm | Flüssiges 60-fps-Bearbeiten direkt in der Großansicht mit transparenter Aktionskette | `pnpm check` grün, Commit |
| **M5** | [`007-export-and-batch-develop.prompt.md`](007-export-and-batch-develop.prompt.md) | Copy/Paste Ops mit Auswahl-Dialog, Presets (`presets/*.json`), Multi-Entwickeln auf Auswahl, `export_writer.rs` + `export_hub.rs` (JPEG/PNG/WebP/TIFF, Resize, ICC, EXIF, Original-Schutz, ZIP-Download), Export-Dialog (`Mod+E`) + Fortschritt | Echter End-to-End-Lightroom-Workflow: Sichten → Bearbeiten → Multi-Entwickeln → Exportieren | `pnpm check` grün, Commit |
| **M6** | [`008-mcp-server.prompt.md`](008-mcp-server.prompt.md) | Neuer Crate `src-tauri/mcp/` (`photo-commander-mcp`), `stdio` + optional `--http` & Server-Route `/mcp`, Fail-Closed-Sicherheit, 12 Tools + Schema-Resources, Integrationstests & Doku (`docs/mcp*.md`) | KI-Agenten können Bibliothek durchsuchen, Vorschauen visuell prüfen, taggen, Varianten entwickeln & exportieren | `pnpm check` + MCP-Tests grün, Commit |

---

## 2. Regeln für alle Meilensteine

1. **Verbindliche Referenzen vor Beginn lesen:** `CLAUDE.md`, `docs/architecture.md`, `prompts/002-lightroom-evolution.design.md` sowie die im jeweiligen Prompt genannten Bestandsdateien.
2. **Ein Kern, zwei/drei Hüllen (`A2`):** Geschäftslogik gehört ausschließlich in `pc_lib` (`src-tauri/src/`). `commands.rs`, `server/src/api.rs` und `mcp/` bleiben dünne Übersetzungsschichten.
3. **Originale sind absolut unveränderlich (`A46`):** Kein Schreibzugriff außerhalb der in `write_guard.rs` erlaubten Module. Jeder Meilenstein enthält oder erweitert Tests, die sicherstellen, dass Originaldateien (Bytes, Größe, `mtime`) unverändert bleiben.
4. **DTO-Synchronität:** Änderungen an `src-tauri/src/model.rs` und `src-tauri/src/error.rs` immer zeitgleich in `src/app/core/**.models.ts` bzw. `fs-error.ts` samt Unit-Test.
5. **Frontend-Architektur:** Angular 22 (zoneless, Signals, `OnPush`, Standalone, `inject()`). `invoke()`/`Channel` nur in `core/backend/call.ts`, `fetch()` nur in `core/backend/http.ts`. Dateinamen nie in `innerHTML`, nie ins Server-Log. `PhotoEntry`-Objektidentität (`A30`) bewahren.
6. **Design-Tokens & i18n:** Farben/Abstände nur als Tokens in `src/styles.css` in jedem Theme (`dark`, `light`); Kontrast-Spec (WCAG AA) muss grün bleiben. Jeder sichtbare Text in `*-texts.ts` + `*-texts.de.ts`, jede Aktion im `action-catalog.ts` + `action-catalog.de.ts` + `keymap.base.json`.
7. **Abhängigkeiten & Lizenzen:** Keine externen CLI-Programme (`exiftool`, `ffmpeg`, `imagemagick` etc.). Neue Rust/npm-Abhängigkeiten nur wenn unbedingt nötig und mit `pnpm notices` dokumentiert. `vendor/craft` niemals von Hand editieren (`A41`).
8. **Qualitäts-Gate:** Am Ende jedes Meilensteins muss `pnpm check` vollständig grün laufen (inkl. `rust:server`, `rust:test`, `lint`, `format:check`, `test`, `build`, `notices:check`). Kein `git push` ohne ausdrückliche Freigabe von Marc.

---

## 3. Modul-Übersicht (Neu & Erweitert)

| Bereich | Neue Module | Erweiterte Bestandsmodule |
|---|---|---|
| **Schemas & Doku** | `docs/schemas/{folder-index,sidecar,preset}-v1.schema.json`, `docs/mcp.md`, `docs/mcp-de.md`, `tests/edit-vectors.json` | `CLAUDE.md`, `docs/architecture.md`, `docs/server*.md`, `docker/unraid-template.xml`, `README*.md` |
| **Rust: Sidecars & Sicherheit** | `src-tauri/src/sidecar.rs`, `src-tauri/src/sidecar_store.rs`, `src-tauri/src/write_guard.rs`, `src-tauri/src/presets.rs` | `read_only.rs` (ersetzt durch `write_guard.rs`), `model.rs`, `error.rs`, `scan.rs`, `scan_hub.rs`, `scan_cache.rs`, `photo_registry.rs`, `app.rs`, `commands.rs`, `settings-schema.json` |
| **Rust: Bild-Engine & Export** | `src-tauri/src/image/edit/{mod,ops,color,curves,geometry,sharpen}.rs`, `src-tauri/src/export_writer.rs`, `src-tauri/src/export_hub.rs` | `image/{develop,decode,render,cache,service,url}.rs`, `server/src/{config,api,images,server}.rs` |
| **Rust: MCP** | `src-tauri/mcp/{Cargo.toml,src/{main,protocol,tools,resources,server}.rs}` | `src-tauri/Cargo.toml` (Workspace-Member `mcp`), `package.json` (`mcp:build`, `rust:*`) |
| **Angular: Tagging, Varianten, Auswahl** | `core/sidecar/*`, `features/photos/{selection.store,tag-filter}.ts`, `features/grid/variant-stack.ts` | `core/photos/*`, `core/actions/*`, `features/photos/photos.store.ts`, `features/grid/*`, `features/inspector/*`, `features/shell/{toolbar,status-bar,esc-step}.ts`, `features/menus/*` |
| **Angular: Editor & Export** | `features/editor/{editor.store,editor-panel,action-chain,curves-editor,crop-overlay,gl-pipeline,canvas-pipeline,edit-math}.ts`, `features/export/{export-dialog,batch-develop-dialog,presets-dialog}.ts` | `features/viewer/*`, `features/inspector/histogram.ts`, `app.*`, `styles.css` |

---

## 4. Querschnitts-Testmatrix

| Invariante | Geprüft in |
|---|---|
| **Originale unverändert** (Hash, Größe, `mtime` vor/nach Tagging, Edit, Varianten, Export, MCP) | M1 (`write_guard.rs`, `app.rs`), M3, M5, M6 |
| **Server Read-Only Default (`PC_WRITABLE=false`)** lehnt jeden Schreib-Command mit 403 `read_only` ab | M1, M2, M3, M5, M6 |
| **Hybrid-Sync-Konflikt** (neuerer Timestamp gewinnt; kopiertes Foto+JSON ohne Ordner-Index übernimmt Tags) | M1, M2 |
| **Löschen mittendrin in Aktionskette** (Farb-Op vor Crop, Rotate vor Crop, erste/mittlere/letzte Op, alle Ops) | M3, M4, M6 |
| **Pixelidentität Rust ↔ WebGL2/TS** über `tests/edit-vectors.json` (max. Abweichung ≤ 1/255) | M3, M4 |
| **Export überschreibt niemals Original** (`would_overwrite_original`, auch über Symlinks & Groß-/Kleinschreibung) | M5, M6 |
| **Performance NAS-Simulation** (1 000 Fotos im Ordner → genau 1 Read für `.photo-commander.json`, 0 Reads für unedited Fotos) | M1, M2 |
| **Tastatur & Barrierefreiheit** (`keymap.spec.ts`, WCAG AA Kontrast-Spec für Farb-Labels, vollständige DE/EN-Kataloge) | M1, M2, M4, M5 |

---

## 5. Risiken & Gegenmaßnahmen

| Risiko | Gegenmaßnahme |
|---|---|
| **WebGL2 vs. Rust Farbabweichung** (Gamma, Rundung, Splines) | Exakte Formeln in `002-lightroom-evolution.design.md` §4 + geteilte `tests/edit-vectors.json` als Pflicht-Test in M3 & M4 |
| **61-MP-RAW beim Bearbeiten / Batch-Export (RAM-Spitzen)** | Nutzung des bestehenden `Budget` (`A17`), 1600/2560px Arbeitskopie für den Editor, maximal 1–2 parallele Full-RAW-Exporte im `export_hub` |
| **Konkurrierende Schreibzugriffe (z. B. Desktop + MCP oder 2 Browser-Tabs)** | Ordner-Mutex + atomares `write_atomic` (Temp + Rename) + Zeitstempel-Merge; bei externer Änderung erkennt Scan/Rescan die neue `mtime` |
| **Keymap-Bruch durch Lightroom-Ziffern (`0–5`, `6–9`, `X`)** | Klare Migration in M1: `keymap.spec.ts` prüft Konfliktfreiheit; `1:1`-Zoom bleibt auf `Z`, Einpassen auf `Mod+0`, Suche auf `/` und `Mod+F`; bestehende Nutzer-Overrides in `keymap.json` bleiben respektiert |
| **TIFF-/WebP-Export ohne C-Bibliotheken** | Reines Rust: `jpeg-encoder` (vorhanden), `png` / `tiff` / `image-webp` (über bestehende Crates/vendored `craft-image-codecs` prüfen, vor Hinzufügen neuer Crates erst Bestand prüfen!) |
| **MCP-SDK-Stabilität in Rust** | Schlanke, standardkonforme JSON-RPC-2.0-Implementierung direkt in `src-tauri/mcp/` (oder etabliertes, minimales MIT/Apache-Crate prüfen) – kein schweres Framework nötig |

---

## 6. Fortschritt

- [x] M1: [`003-sidecars-and-tagging.prompt.md`](003-sidecars-and-tagging.prompt.md)
- [x] M2: [`004-variants-and-multiselect.prompt.md`](004-variants-and-multiselect.prompt.md)
- [x] M3: [`005-edit-engine-and-pipeline.prompt.md`](005-edit-engine-and-pipeline.prompt.md)
- [ ] M4: [`006-edit-ui-and-action-chain.prompt.md`](006-edit-ui-and-action-chain.prompt.md)
- [ ] M5: [`007-export-and-batch-develop.prompt.md`](007-export-and-batch-develop.prompt.md)
- [ ] M6: [`008-mcp-server.prompt.md`](008-mcp-server.prompt.md)
