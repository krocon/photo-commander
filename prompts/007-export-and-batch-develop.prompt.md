# Prompt 007 (M5): Exportieren (Entwickeln) & Multi-Entwickeln (Batch & Presets)

> **Meilenstein 5** aus [`002-lightroom-evolution.plan.md`](002-lightroom-evolution.plan.md).
> **Voraussetzung:** M2 (`004`), M3 (`005`) und M4 (`006`) sind abgeschlossen und auf `main`.
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `docs/architecture.md` (`A5`, `A17`, `A20`, `A21`, `A42`, `A43`)
> - `prompts/002-lightroom-evolution.design.md` (`A46`, `A47`, `A56–A58`, `E32`, `E33`, §3.3, §5, §6)
> - Bestandscode: `src-tauri/src/{write_guard,sidecar,sidecar_store,app,commands,error,model,streams,fs_atomic}.rs`, `src-tauri/src/image/{develop,decode,render,budget,edit/mod}.rs`, `src-tauri/server/src/{api,images,server}.rs`, `src/app/features/photos/{photos.store,selection.store}.ts`, `src/app/features/editor/editor.store.ts`, `src/app/shared/dialog/*`.

---

## 1. Ziel

Vollende den Lightroom-Workflow mit beiden Säulen des **Multi-Entwickelns**:
1. **Batch-Entwicklung & Presets:** Bearbeitungs-Aktionen gezielt von einem Bild kopieren und auf 1 oder N markierte Bilder anwenden (mit Auswahl, welche Ops übertragen werden) sowie eigene JSON-Presets verwalten.
2. **Exportieren (Entwickeln):** 1 oder N ausgewählte (oder gefilterte) Fotos/Varianten in voller Qualität (inkl. RAW-Sensor-Entwicklung) als JPEG, PNG, WebP oder TIFF exportieren – mit Speicherbudget, Fortschrittsstrom, Abbruch, EXIF/ICC-Erhalt, Browser-ZIP-Download und eisernem Original-Schutz.

**Nicht in diesem Meilenstein:**
- MCP-Server (`photo-commander-mcp`) → M6 (`008`).

---

## 2. Anforderungen im Detail

### 2.1 Batch-Entwicklung & Presets (`A58`, `E32`)

1. **JSON Schema:** `docs/schemas/preset-v1.schema.json` (Draft 2020-12) anlegen.
2. **Rust `src-tauri/src/presets.rs`:**
   - Speichert Presets als `<config>/presets/<slug>.json` (atomar via `fs_atomic::write_atomic`, registriert in `write_guard.rs` unter `OWN_FILES`!).
   - Validiert Preset-Namen, erzeugt sicheren Dateinamen-Slug (`a-z0-9-`), validiert alle `ops` über `image::edit::ops`.
   - Commands in `AppCore`, `commands.rs`, `lib.rs`, `server/src/api.rs`:
     - `list_presets() -> Vec<EditPreset>` (lesend, immer erlaubt).
     - `save_preset(name, ops) -> EditPreset` (prüft `self.writable`).
     - `delete_preset(slug) -> void` (prüft `self.writable`).
3. **Batch-Anwenden (`batch_apply_ops`):**
   - Command: `batch_apply_ops(scanId, photoIds: string[], ops: Vec<EditOpTemplate>, mode: BatchOpMode) -> Vec<ItemState>`
   - Drei klare Modi (`BatchOpMode`):
     - `append`: hängt alle übergebenen Ops mit frischen IDs an jede Aktionskette an.
     - `replaceTypes`: ersetzt vorhandene letzte Ops desselben `op`-Typs (und hängt fehlende Typen an) — Standard für „Einstellungen übertragen“!
     - `replaceAll`: ersetzt die bekannten Ops jedes Zielbilds komplett (behält etwaige unbekannte Forward-Compat-Ops!).
   - Prüft `self.writable`, validiert alle `photoIds` über `PhotoRegistry`, schreibt jede Sidecar-Datei atomar (spiegelt Tags), aktualisiert `editHash` in `PhotoRegistry` und liefert die aktualisierten `ItemState`s zurück.
4. **Frontend Copy/Paste & Presets-UI:**
   - Aktionen (`action-catalog.ts` + `.de.ts`, `keymap.base.json`):
     - `editor.copyOps` (`Mod+Alt+C`): öffnet kompakten Auswahl-Dialog (oder kopiert alle aktiven Ops in internen Clipboard-Store; `crop`/`rotate`/`flip` sind im Einfügen-Dialog standardmäßig **abgewählt**, Licht/Farbe/Kurven/Schärfen **angewählt**!).
     - `editor.pasteOps` (`Mod+Alt+V`): öffnet Dialog „Bearbeitungen auf N Bilder anwenden“ mit Checkboxen je Op-Typ und Moduswahl (`Typen ersetzen` / `Anhängen` / `Alles ersetzen`).
     - `editor.savePreset` / `editor.applyPreset`: Presets speichern (aus aktuellem Foto), verwalten (löschen) und auf 1 oder N markierte Bilder anwenden (im Editor-Panel, Kontextmenü und Befehlspalette).

### 2.2 Export-Engine (`src-tauri/src/export_writer.rs` & `src-tauri/src/export_hub.rs`, `A46`, `A56`, `A57`, `E33`)

1. **Sicherheits-Invariante (`export_writer.rs` + `write_guard.rs`):**
   - `export_writer.rs` wird in `write_guard.rs` als zweites explizit erlaubtes Schreibmodul eingetragen.
   - **Eiserner Original-Schutz:** Vor jedem Schreiben einer Ausgabedatei prüft `export_writer`:
     - Zielordner darf kein Symlink außerhalb erlaubter Wurzeln sein (im Server-Modus strikt `LinkGuard`; auf Desktop vom Nutzer im Dialog gewählt oder Unterordner des geöffneten Foto-Ordners).
     - **Original-Schutz-Check:** Ist die Zieldatei (auch nach `canonicalize`/case-insensitivem Vergleich auf macOS/Windows!) identisch mit dem Quell-Original ODER einer beliebigen anderen existierenden Foto-Datei (`PhotoFormat::from_ext`), die im Zielordner nicht selbst ein Export-Konflikt ist? → **Hart ablehnen** mit `FsErrorCode::WouldOverwriteOriginal` (HTTP 409) bei `conflict: 'overwrite'` bzw. Quellpfad-Kollision! (Insbesondere: wenn `destination` = Quellordner, darf `overwrite` niemals ein Original berühren.)
     - Schreiben erfolgt stets atomar (Temp-Datei + Rename) bzw. sauber ohne halbe Dateien bei Abbruch.
2. **Encoding & Farbmanagement (`A57`):**
   - Prüfe vor Hinzufügen neuer Crates den Bestand (`jpeg-encoder`, `craft-image-codecs`, `craft-cms`, `craft-metadata`, `image`). Ergänze nur reine Rust-Encoder (keine C-Abhängigkeiten!) für:
     - **JPEG**: `jpeg-encoder` (Qualität 60–100, ICC-Profil eingebettet).
     - **PNG**: 8-Bit und 16-Bit RGB/Gray (ICC-Profil `iCCP`-Chunk).
     - **WebP**: verlustbehaftet / verlustfrei (reines Rust).
     - **TIFF**: 8-Bit und 16-Bit unkomprimiert/Deflate (ICC-Profil).
   - **Farbraum (`ExportColorSpace`):**
     - `srgb`: wandelt über `craft-cms` sauber nach sRGB um (wenn Quell-ICC ≠ sRGB), bindet sRGB-Profil oder kein Fremdprofil ein.
     - `displayP3`: wandelt sauber nach Display P3 und bettet P3-ICC ein.
     - `original`: behält das Quell-ICC-Profil bei.
   - **EXIF (`keepExif: true`):**
     - Übernimmt Kamera-EXIF (Aufnahmedatum, Kamera, Objektiv, Belichtung, ISO, GPS etc.) aus dem Original über `craft-metadata`, setzt dabei aber zwingend **Orientierung = `1`** (`A20`, weil Pixel bereits aufrecht gedreht & ggf. beschnitten sind!) und entfernt alte eingebettete Thumbnails (die sonst noch unbeschnitten/unbearbeitet wären!).
     - Bei `keepExif: false`: keinerlei EXIF/GPS-Daten in der Ausgabedatei.
3. **Dateinamens-Muster & Varianten-Suffix:**
   - Standard-Muster: `{stem}{variantSuffix}` (z. B. `DSC01510.jpg` für Basis, `DSC01510-01.jpg` oder `DSC01510-sw-16-9.jpg` wenn `variantLabel` gesetzt und sicher als Dateiname bereinigt).
   - Konflikt-Strategien:
     - `unique`: hängt `_1`, `_2`, … an.
     - `skip`: überspringt existierende Datei (`ExportEvent::FileSkipped`).
     - `overwrite`: überschreibt nur **Nicht-Originale** (Originale bleiben durch `WouldOverwriteOriginal` geschützt!).
4. **Parallelität, Budget & Event-Strom (`export_hub.rs`, `A56`):**
   - Begrenzte Parallelität (z. B. `min(2, Kerne / 2).max(1)` für Full-RAW-Entwicklung, max. `min(4, Kerne)` für JPEG/PNG) unter Nutzung des gemeinsamen `Budget` (`A17`) – kein OOM bei 61-MP-Stapeln!
   - Streamt `ExportEvent` (`Started`, `FileDone`, `FileSkipped`, `FileFailed`, `Done`, `Cancelled`) über `Channel` (Desktop) bzw. SSE (Server) mit `AbortSignal` / `cancel_stream`-Abbruch (`A5`).
   - **Browser-Download (`destination: { kind: 'download' }`):**
     - Funktioniert **auch bei `PC_WRITABLE=false`**!
     - Bei 1 Bild: stellt die entwickelte Datei unter einmaligem Kurzzeit-Token `GET /export/<token>` (TTL 5 min, max. 4 Downloads gleichzeitig, im App-Cache-Temp-Ordner automatisch aufgeräumt) zum Download bereit.
     - Bei ≥ 2 Bildern: packt die entwickelten Dateien in ein unkomprimiertes Store-ZIP (sehr schnell, Bilder sind ohnehin komprimiert, kein RAM-Blowup) und liefert den `downloadToken` im `ExportEvent::Done`.
   - **Desktop-Dialog Command:** `pick_export_folder(defaultPath?: string) -> Option<string>` (nur Desktop).

### 2.3 Frontend: Export-Dialog & Status (`E32`, `E33`)

1. **Aktion & Shortcut:** `photo.export` (`Mod+E`) in `action-catalog.ts` + `.de.ts` + `keymap.base.json`, erreichbar aus Raster (wirkt auf Mehrfachauswahl oder Cursor-Foto), Großansicht, Kontextmenü, Menübar und Befehlspalette.
2. **`ExportDialog` (`src/app/features/export/export-dialog.*`):**
   - Zeigt klar, **was** exportiert wird (z. B. „14 ausgewählte Fotos“ + optional schneller Filter-Schalter „Abgelehnte ausschließen“ standardmäßig **an**!).
   - Optionen (Vorgaben aus `settings-schema.json`: `editor.defaultExportFormat`, `editor.defaultExportQuality`, `editor.defaultExportSubfolder`):
     - Format (`JPEG`, `PNG`, `WebP`, `TIFF`), Qualität (60–100 bei JPEG/WebP), Bittiefe (8/16 Bit bei PNG/TIFF).
     - Größe: Original / Lange Seite begrenzen (`1280`, `1920`, `2048`, `3840` oder eigene Zahl).
     - Farbraum (`sRGB`, `Display P3`, `Original beibehalten`) & Checkbox „EXIF-Aufnahmedaten übernehmen“.
     - Ziel:
       - Desktop: „Unterordner im Foto-Ordner“ (Default `jpg-out`) ODER „Ordner wählen…“ (`pick_export_folder`).
       - Server (`PC_WRITABLE=false`): direkt „Im Browser herunterladen (JPEG / ZIP)“.
       - Server (`PC_WRITABLE=true`): Wahl zwischen „Im Browser herunterladen“ und „Unterordner im Foto-Ordner“.
     - Konfliktverhalten (`Nummer anhängen` / `Überspringen` / `Überschreiben`).
   - Live-Fortschritt (Balken + `7 / 14 · DSC01510.jpg` + „Abbrechen“-Knopf), danach kompakte Zusammenfassung (geschrieben / übersprungen / Fehler, plus Desktop-Knopf „Zielordner öffnen“).
3. **Einstellungen & Dokumentation:**
   - Neue Default-Einstellungen in `settings-schema.json` + Settings-Dialog (Abschnitt „Export“).
   - `pnpm notices` ausführen, falls neue Rust-Crates hinzugekommen sind!

---

## 3. Pflicht-Tests & Akzeptanzkriterien

1. **Rust:**
   - `presets.rs`: Erstellen, Listen, Löschen, Slug-Sicherheit (`../` abgelehnt), invalide Ops abgelehnt.
   - `app.rs`: `batch_apply_ops` in allen 3 Modi (`append`, `replaceTypes`, `replaceAll`) auf Mischung aus Basis-Fotos und Varianten; `PC_WRITABLE=false` → 403.
   - `export_writer.rs` & `export_hub.rs`:
     - Export eines bearbeiteten RAWs (synthetisches Sensor-DNG) und JPEGs nach JPEG, PNG (8/16-bit), WebP, TIFF.
     - Verify: Ausgabedatei hat korrekte Maße (nach Crop & Resize), korrektes ICC-Profil, EXIF-Orientierung = `1` (bei `keepExif: true`) bzw. kein EXIF (bei `keepExif: false`).
     - **Original-Schutz:** Versuch, in den Quellordner mit `conflict: 'overwrite'` auf dasselbe Format/denselben Namen zu exportieren, schlägt hart mit `WouldOverwriteOriginal` fehl; Originaldatei bleibt bit-identisch!
     - Abbruch mitten im Batch-Export bricht sauber ab und hinterlässt keine halben Temp-Dateien.
     - Server-Download-Token (`PC_WRITABLE=false`): Einzeldatei + Multi-Foto-ZIP lieferbar, abgelaufener/unbekannter Token → 404.
   - `write_guard.rs` & `commands::command_rules` grün.
2. **Frontend:**
   - `batch-develop-dialog.spec.ts` (Op-Auswahl, Crop standardmäßig aus, alle 3 Modi).
   - `export-dialog.spec.ts` (Desktop vs. Server Read-Only vs. Server Writable, „Abgelehnte ausschließen“, Fortschritt & Abbruch, Download-Trigger).
   - `keymap.spec.ts`, i18n-Specs, Kontrast-Spec.
3. **Abschluss-Gate:** `pnpm check` (inkl. `pnpm notices:check`) komplett grün; Conventional Commit (z. B. `feat(export): batch develop, presets and multi-format photo export`). Kein `git push`.
