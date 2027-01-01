# Prompt 003 (M1): Sidecar-Fundament, Original-Schutz & Tagging

> **Meilenstein 1** aus [`002-lightroom-evolution.plan.md`](002-lightroom-evolution.plan.md).
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `docs/architecture.md` (`A1–A45`)
> - `prompts/002-lightroom-evolution.design.md` (`A46–A51`, `A61–A62`, `E21–E23`, `E27`, `E34`, §3, §5, §6)
> - Bestandscode: `src-tauri/src/{read_only,error,model,scan,scan_hub,scan_cache,photo_registry,app,commands,fs_atomic}.rs`, `src-tauri/server/src/{config,api,server}.rs`, `src/app/core/actions/{action-catalog,keymap.base.json,keyboard-dispatcher}.ts`, `src/app/features/photos/{photos.store,photo-filter}.ts`, `src/app/features/grid/{tile-renderer,justified-renderer,tiles.css}.ts`, `src/app/features/inspector/inspector.*`, `src/app/features/shell/toolbar.*`.

---

## 1. Ziel

Errichte das sichere Sidecar-Fundament und komplettes Foto-Tagging (Sterne `0–5`, Farben Rot/Gelb/Grün/Blau, Flag „zum Löschen“) inklusive blitzschnellem Ordner-Index, Filterung, Lightroom-Tastaturkürzeln und Read-Only-Default im Server-Modus.

**Nicht in diesem Meilenstein:**
- Mehrere Varianten (`.01.json`, `.02.json`) und Mehrfachauswahl im Raster → M2 (`004`).
- Bild-Editier-Engine und Editor-UI → M3 (`005`) & M4 (`006`).
- Exportieren / Multi-Entwickeln → M5 (`007`).
- MCP-Server → M6 (`008`).
- Bewusst ausgeschlossen laut Design: freie Schlagwörter, Papierkorb-/Löschaktion für Originale, XMP-Sidecars.

---

## 2. Anforderungen im Detail

### 2.1 Original-Schutz & Server-Schreibmodus (`A46`, `A47`)

1. **`src-tauri/src/write_guard.rs`** (ersetzt `read_only.rs`):
   - Erhält die statische Quellcode-Prüfung, aktualisiert aber die erlaubten Schreibmodule explizit:
     - App-eigene Dateien (`Dirs`): `src/fs_atomic.rs`, `src/config_file.rs`, `src/scan_cache.rs`, `src/image/cache.rs`, `src/settings_export.rs` (wie bisher).
     - Kontrollierte Foto-Ordner-Module: `src/sidecar_store.rs` (und später `src/export_writer.rs` ab M5).
   - Strenger Test in `sidecar_store.rs` und `app.rs`:
     - `sidecar_store` darf **ausschließlich** `.photo-commander.json` und `<foto>.json` (bzw. vorbereitend `<foto>.<nn>.json`) schreiben oder leere Sidecars entfernen.
     - Jeder Zielpfad wird über `LinkGuard` geprüft, Symlinks als Ziel werden abgelehnt, jede Dateiendung die `PhotoFormat::from_ext` entspricht wird vor jedem Schreib-/Löschaufruf hart abgewiesen.
     - Original-Fotodateien bleiben nachweislich bit-identisch (`snapshot`-Test in `app.rs`).
2. **Server `PC_WRITABLE` (`A47`):**
   - `src-tauri/server/src/config.rs`: neue optionale Umgebungsvariable `PC_WRITABLE` (`true`/`false`/`1`/`0`, Standard **`false`**). Ungültige Werte führen zu klarer Start-Fehlermeldung (Fail Closed).
   - `AppCore::new` erhält `writable: bool` in `app::Options` (Desktop: `true`; Server: `config.writable`).
   - Neue `FsErrorCode::ReadOnly` (HTTP `403 Forbidden`) und `FsErrorCode::InvalidSidecar` (HTTP `422 Unprocessable Entity`) in `src-tauri/src/error.rs`, `src-tauri/server/src/api.rs` und `src/app/core/errors/fs-error.ts` (+ DE/EN Fehlertexte).
   - `LibraryState` erhält `capabilities: Capabilities { writable, canPick, canExportToFolder }`.

### 2.2 Offene JSON-Schemas & Sidecar-Store (`A48`, `A50`, `A51`, `A61`, `A62`)

1. **JSON Schemas anlegen** (Draft 2020-12):
   - `docs/schemas/folder-index-v1.schema.json` (für `.photo-commander.json`)
   - `docs/schemas/sidecar-v1.schema.json` (für `<photo>.json` und vorbereitend `<photo>.<nn>.json`)
2. **`src-tauri/src/sidecar.rs`** (reine Datenstrukturen, Parsing, Validierung, Merge, kein I/O):
   - Typen: `ColorLabel` (`Red | Yellow | Green | Blue`), `PhotoTags` (`rating: u8`, `color: Option<ColorLabel>`, `rejected: bool`, `updated_at: Option<String>`), `FolderIndex`, `FolderIndexItem`, `PhotoSidecarFile`, `EditOp` (bereits generisch mit `id`, `op`, `enabled`, `label`, `params: serde_json::Value` für Forward Compatibility!).
   - Unbekannte Felder (`#[serde(flatten)] extra: BTreeMap<String, Value>`) bleiben beim Roundtrip erhalten (`A50`).
   - Kanonisches Pretty-JSON (2 Spaces, sortierte Schlüssel, abschließendes `\n`).
   - `reconcile_tags(index: Option<&PhotoTags>, sidecar: Option<&PhotoTags>) -> PhotoTags`: neueres ISO-8601 UTC `updatedAt` gewinnt; bei Gleichstand gewinnt der Ordner-Index; ohne Ordner-Index gewinnt die Seitendatei (wichtig beim Kopieren von Foto + `.json`!).
   - Validierung von `rating` (`0..=5`), Farben, Dateinamen-Zuordnung (`sidecar_kind(name) -> Base(photo_name) | Variant(photo_name, nn) | None`).
3. **`src-tauri/src/sidecar_store.rs`** (atomares Lesen/Schreiben + Ordner-Mutex):
   - `read_folder_index(dir: &Path, guard: &LinkGuard) -> Result<Option<FolderIndex>, FsError>` (bei defektem JSON kein Crash: sauberer Fallback + Warnung im Rückgabewert, Originaldatei nicht still überschreiben, solange Nutzer nicht explizit schreibt).
   - `read_sidecar(path: &Path, guard: &LinkGuard)` für vorhandene `<foto>.json`.
   - `set_tags(folder, entries: &[(PathBuf, PhotoTagsPatch)], guard)`:
     - Serialisiert pro Ordner über einen Ordner-Lock (`Mutex` in Map).
     - Schreibt `.photo-commander.json` atomar (`fs_atomic::write_atomic`).
     - Räumt leere Einträge auf (`rating == 0 && color.is_none() && !rejected`); wird `items` komplett leer, entfernt `.photo-commander.json` (`A61`).
     - Existiert für ein betroffenes Foto bereits `<foto>.json`, wird dessen `tags`-Block mit demselben UTC-`updatedAt` ebenfalls atomar aktualisiert (bestehende `ops` & `extra` bleiben unberührt!).
     - Existiert noch keine `<foto>.json`, wird **keine** Einzel-Seitendatei angelegt!

### 2.3 Scanner- & Registry-Integration (`A62`)

- `scan::walk` liest im bestehenden `read_dir` pro Ordner:
  - Fotos wie bisher.
  - Wenn `.photo-commander.json` existiert: 1× einlesen!
  - Wenn eine passende `<foto>.json` im Ordner liegt: deren `mtime`/`size` merken; Inhalt nur einlesen, falls sie nicht im Cache mit identischem `(size, modified_ms)` liegt, um `tags` (Hybrid-Sync) und `opCount`/`editHash` zu liefern.
- **`ScanEvent` & `ItemState`:**
  - `PhotoEntry` bleibt leichtgewichtig und hält seine Objektidentität (`A30`); die Tag-/Edit-Zustände kommen über ein neues `ScanEvent::States { items: Vec<ItemState> }` (und im Scan-Cache mitgespeichert).
- **Neuer Command `set_tags`:**
  - Signatur: `set_tags(scanId: string, photoIds: string[], patch: PhotoTagsPatch) -> ItemState[]`
  - Registriert in `AppCore`, `src-tauri/src/commands.rs`, `src-tauri/src/lib.rs`, `src-tauri/server/src/api.rs`.
  - Prüft `self.writable` → sonst `FsErrorCode::ReadOnly`.
  - Prüft alle `photoIds` über `PhotoRegistry` → sonst `UnknownScan` / `UnknownPhoto`.

### 2.4 Frontend: Store, Tagging, Tastaturkürzel, Grid-Overlays, Filter & Inspector (`E21–E23`, `E27`)

1. **API & Store:**
   - Neue Fassade `src/app/core/sidecar/sidecar-api.ts` + `sidecar.models.ts` + Fake `src/testing/fake-sidecar-api.ts` (eingebunden in `fakes()`).
   - `PhotosStore` hält `private states = new Map<string, ItemState>()` + `stateVersion = signal(0)` + `stateOf(id): ItemState` (analog zu `metaOf(id)`, damit `PhotoEntry`-Objektidentität für GuiExpert-Table erhalten bleibt!).
   - Optimistisches Update beim Taggen (sofortiges UI-Feedback < 16 ms) + entprellter/serieller Backend-Write; bei Fehler Rollback + `NoticeService`-Fehlermeldung.
2. **Lightroom-Tastaturkürzel (`E21`, `E22`):**
   - `action-catalog.ts` + `action-catalog.de.ts` + `keymap.base.json`:
     - Neue Aktionsgruppe `'tagging'`.
     - Aktionen im Kontext `grid` und `viewer` (oder `global` wenn Foto fokussiert und kein Modal/Input aktiv):
       - `tag.rating.0` (`0`), `tag.rating.1..5` (`1`–`5`)
       - `tag.color.red` (`6`), `tag.color.yellow` (`7`), `tag.color.green` (`8`), `tag.color.blue` (`9`) — Toggle-Verhalten!
       - `tag.rejected` (`x`) — Toggle-Verhalten!
       - `Shift+0..9` und `Shift+x`: Tag setzen + sofort 1 Foto weiterblättern (`E22`).
     - **Konflikte sauber auflösen:**
       - `viewer.toggleActual`: Taste `1` entfernen (`z` bleibt!).
       - `viewer.fit`: Taste `0` entfernen (`Mod+0` bleibt!).
       - Ziffern-Direktfilter im Raster (`E2`) entfernen: Suche startet konsistent über `/` und `Mod+F`.
     - Neue Einstellungen in `settings-schema.json`: `grid.tagBadges` (`bool`, default `true`), `tagging.autoAdvance` (`bool`, default `false`).
   - Alle bestehenden Tests (`keymap.spec.ts`, `keyboard-dispatcher.spec.ts`, `photo-grid.spec.ts`, `viewer.spec.ts`) entsprechend anpassen.
3. **Raster-Overlays (`tile-renderer.ts`, `justified-renderer.ts`, `tiles.css`, `src/styles.css`):**
   - Neue CSS-Tokens in **beiden** Themes (`dark` und `light`, WCAG-AA-geprüft!):
     - `--pc-star`, `--pc-color-red`, `--pc-color-yellow`, `--pc-color-green`, `--pc-color-blue`, `--pc-rejected-bg`.
   - Kachel-Darstellung (reines DOM, performant beim Scrollen, `textContent` only):
     - Sterne (`★` 1–5) kompakt am unteren Kachelrand (nur sichtbar wenn `rating > 0` und `grid.tagBadges` an).
     - Farblabel: dezenter farbiger Streifen / Punkt an der Kachel.
     - „Zum Löschen“ (`rejected: true`): Kachel leicht abgedunkelt (`opacity`) + kleines klares `✕`-Abgelehnt-Badge.
   - Live-Update einzelner Kacheln ohne komplettes Neurendern der Table (`refreshTagOverlay` oder selektives DOM-Update).
4. **Filterleiste (`toolbar.*`, `photo-filter.ts`, `PhotosStore`):**
   - Filter-Signale in `PhotosStore`: `minRating` (`null | 0 | 1 | 2 | 3 | 4 | 5`, wobei `0` = „Unbewertet“), `colors: Set<ColorLabel>`, `rejectedFilter: 'all' | 'hide' | 'only'`.
   - Kompakte Filter-Controls in der Toolbar (neben Format-Filter); `filtered()` und `clearFilter()` umfassen alle Tag-Filter.
   - Sortieroption optional erweitern um `rating` (`library.sort`: `name | taken | modified | size | rating`)? **Ja**, in `settings-schema.json` + `photo-order.ts` direkt mit aufnehmen (sehr nützlich!).
5. **Großansicht, Inspector & Kontextmenü:**
   - Großansicht-Toolbar zeigt aktuelle Bewertung/Farbe/Lösch-Flag des Fotos (klickbar wenn `writable`).
   - Inspector zeigt kompakte Tagging-Zeile (Sterne 1–5 klickbar, 4 Farbpunkte, „Zum Löschen“-Toggle); im Read-Only-Modus rein anzeigend.
   - Kontextmenü (`context-menu.service.ts`) erhält Unterbereich / Einträge für Bewertung, Farbe und „Zum Löschen“ (ausgeblendet/disabled bei `!writable`).
   - Alle Texte zweisprachig (EN + DE).

### 2.5 Dokumentation aktualisieren

- `CLAUDE.md` (Regel „Nie unter einem Foto-Ordner schreiben“ auf `A46` aktualisieren)
- `docs/architecture.md` (Abschnitt `A46–A51`, `A61–A62` ergänzen)
- `docs/server.md`, `docs/server-de.md`, `docker/unraid-template.xml` (`PC_WRITABLE`, Default `false`)

---

## 3. Pflicht-Tests & Akzeptanzkriterien

1. **Rust (`pnpm rust:test`, `pnpm rust:lint`, `pnpm rust:server`, `pnpm rust:fmt`):**
   - `write_guard.rs`: prüft, dass nur erlaubte Module schreiben und kein Code Originale anfasst.
   - `sidecar.rs` & `sidecar_store.rs`: Roundtrip JSON, Erhalt unbekannter Felder, Hybrid-Sync (neuerer Timestamp gewinnt; Foto+JSON ohne Index), Aufräumen leerer Einträge/Dateien, Symlink-Ablehnung, Ablehnung von Foto-Erweiterungen, parallele Schreibzugriffe.
   - `scan.rs` / `app.rs`: 1 000 Fotos im Ordner mit `.photo-commander.json` → Tags sofort da, Originale bit-identisch; Server mit `PC_WRITABLE=false` gibt 403 `read_only`, mit `PC_WRITABLE=true` schreibt er `.photo-commander.json`.
   - `commands::command_rules` in `commands.rs`: neue Commands sind `async` und registriert.
2. **Frontend (`pnpm test`, `pnpm lint`, `pnpm format:check`, `pnpm build`):**
   - `photo-filter.spec.ts` (Sterne, Farben, Abgelehnt, Kombinationen), `photo-order.spec.ts` (Sortierung nach Bewertung).
   - `photos.store.spec.ts` (optimistisches Tagging, Rollback bei Fehler, `PhotoEntry`-Identität unverändert).
   - `keymap.spec.ts` (keine Konflikte, Lightroom-Kürzel `0–9`, `X`, `Shift+0..9`, `Z`).
   - Kontrast-Spec für neue Farb-Label-Tokens in `dark` und `light`, i18n-Vollständigkeits-Specs (`catalog-check.ts`).
3. **Abschluss-Gate:** `pnpm check` läuft vollständig grün; abschließender Conventional Commit (z. B. `feat(tagging): hybrid JSON sidecars, original-safety guard and Lightroom tagging`). Kein `git push`.
