# Prompt 012 (M1): Culling, Augen-Schärfe, Blinzel-Erkennung & Vergleichsansicht

> **Meilenstein 1** aus [`011-portrait-workflow-pro.plan.md`](011-portrait-workflow-pro.plan.md).
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `prompts/011-portrait-workflow-pro.design.md` (`A79`, `E47–E49`, `E56`, §4.1)
> - Bestandscode: `src-tauri/src/image/detect/{mod,faces,eyes}.rs`, `src-tauri/src/{app,model,commands,lib}.rs`, `src-tauri/server/src/api.rs`, `src-tauri/mcp/src/{tools,tests}.rs`, `src/app/features/photos/{photos.store,selection.store}.ts`, `src/app/features/grid/*`, `src/app/features/viewer/{viewer,viewer-stage,viewer.store}.ts`, `src/app/features/shell/esc-step.ts`, `src/app/core/actions/{action-catalog*,keymap.base.json}`.

---

## 1. Ziel

Beschleunige das Aussortieren (Culling) von Porträt- und Gruppenserien massiv — **ohne neue ML-Modelle** und **strikt Read-Only**:

1. **Lokale Augen-Schärfe- & Blinzel-Analyse (`A79`)** direkt auf den 468 FaceMesh-Landmarks (`extract_faces()`).
2. **1-Klick-Augen-Zoom (`Shift+z`)** & **Gesichts-Folgen beim Blättern (`Shift+f`)** im 100-%-Zoom.
3. **Vergleichsansicht (2–4 Fotos nebeneinander)** (`c` im Raster / `n` global & Viewer) mit synchronem 100-%-Gesichts-/Augenzoom und direkter Bewertung (`1–5`, `X`).

**Nicht in diesem Meilenstein:**
- Neue Bildoperationen (`lineHeal`, `skinTone`, `colorGrading`, `portraitBokeh`) → M2–M4 (`013`–`015`).
- Automatische Hintergrund-Analyse beim normalen Ordner-Öffnen (NAS-Performance `A62` darf nicht verlangsamt werden — Analyse läuft stets gezielt On-Demand).

---

## 2. Anforderungen im Detail

### 2.1 Rust-Kern: Portrait-Qualitätsanalyse (`src-tauri/src/image/detect/quality.rs`)

1. **Neue DTOs in `src-tauri/src/model.rs` (synchron in `src/app/core/sidecar/sidecar.models.ts`):**
   - `EyeBlinkState`: `Open | Squinting | Closed` (`"open" | "squinting" | "closed"`).
   - `FaceQualityReport`:
     - `face_index: usize`
     - `bounds: DetectedMaskBounds` (`x, y, width, height`, normiert `0..1`)
     - `left_eye: [f32; 2]`, `right_eye: [f32; 2]` (normierte Augen-Mittelpunkte)
     - `best_eye: [f32; 2]` (schärferes Auge, Fallback auf Gesichtsmitte)
     - `ear: f32` (Minimum aus linkem und rechtem Eye Aspect Ratio, endlich)
     - `blink: EyeBlinkState` (`ear < 0.17` → `Closed`, `< 0.23` → `Squinting`, sonst `Open`)
     - `sharpness: f32` (`0.0..=100.0`, normierte Laplacian-Energie im Augen-Bereich)
   - `PhotoQualityReport`:
     - `photo_id: String`
     - `face_count: usize`
     - `any_closed: bool`, `any_squinting: bool`
     - `best_sharpness: f32` (höchster Schärfe-Score, `0.0` bei 0 Gesichtern)
     - `primary_eye: Option<[f32; 2]>` (Fokus-Ziel für 100-%-Augen-Zoom / Gesichts-Folgen)
     - `faces: Vec<FaceQualityReport>`
   - `AnalyzeQualityRequest { scan_id: String, photo_ids: Vec<String> }` (Deckelung: max. `200` Fotos pro Aufruf; leere Liste = Fehler `InvalidArgument`).
   - `AnalyzeQualityResponse { items: Vec<PhotoQualityReport> }`.
2. **Algorithmus (`detect/quality.rs`, `A79`):**
   - Nutzt `faces::extract_faces()` auf der 1600-px-Vorschau (genau ein Durchlauf pro Foto).
   - EAR exakt nach Design `011` §4.1 (MediaPipe-Indizes `33/133/160/144/158/153` links, `362/263/385/380/387/373` rechts).
   - Iris-Schärfe: 3×3-Laplacian im Luminanzkanal auf beiden Augen-BBoxes (+15 % Margin), RMS/90.-Perzentil skaliert auf `0..100` (`f32::is_finite()` garantiert).
   - **Read-Only & Caching:** `AppCore` hält einen begrenzten In-Memory-LRU-Cache `(photo_path_hash, mtime, size) -> PhotoQualityReport` (max. 2 000 Einträge), sodass wiederholte Abfragen im selben Ordner 0 ms kosten. **Kein Schreiben im Foto-Ordner (`A46`, `A69`)!**
   - Ohne Feature `face-detect` (`--no-default-features` / `pnpm rust:server`): gibt sauber `FsErrorCode::DetectionUnavailable` (`501`) zurück — `pnpm rust:server` bleibt grün!
3. **Ein Kern, drei Hüllen (`A2`, `A59`):**
   - `AppCore::analyze_portrait_quality(&self, req: AnalyzeQualityRequest) -> Result<AnalyzeQualityResponse, FsError>` (strikt Read-Only, auch bei `PC_WRITABLE=false` erlaubt).
   - Tauri Command `analyze_portrait_quality` in `commands.rs` (`async fn` + `blocking`, registriert in `lib.rs`, `command_rules`-Test-Zähler mitführen).
   - HTTP-Endpunkt `"analyze_portrait_profile"` / `"analyze_portrait_quality"` in `server/src/api.rs` (Read-Only erlaubt, 501 ohne `face-detect`).
   - **MCP (`src-tauri/mcp/src/tools.rs`):** Read-Only-Tool oder Parameter-Erweiterung: prüfe ob ein schlankes Read-Only-Tool `analyze_portrait_quality` (mit `readOnlyHint: true`, immer in `tools/list` sichtbar) sauber integriert wird; aktualisiere Tool-Zähler in `mcp/src/tests.rs`, `server/src/api.rs` und `docs/mcp*.md` konsistent!

### 2.2 Frontend: Culling-Badges, Augen-Zoom & Gesichts-Folgen (`E47`, `E49`)

1. **API & Fakes (`src/app/core/sidecar/` & `src/testing/`):**
   - `SidecarApi.analyzePortraitQuality(req)` + `FakeSidecarApi` (deterministische Testdaten inkl. offene/blinzende Augen & `primaryEye`) + Unit-Tests in `sidecar-api.spec.ts`.
2. **Qualitäts-Store / Erweiterung (`PhotosStore` oder dedizierter `PortraitQualityStore`):**
   - Speichert `Map<photoId, PhotoQualityReport>` neben `PhotoEntry` (A30: `PhotoEntry`-Identität niemals verändern!).
   - On-Demand-Aktion in der Raster-Filterleiste / Toolbar: **„Augen prüfen“** (`photos.analyzeEyes`) analysiert aktuelle Auswahl (oder sichtbare Fotos, in Batches à 20 mit Fortschritt/Abbruch).
   - Optionale Filter-Chips nach Analyse: **„Offene Augen“** (blendet `anyClosed === true` aus) und Sortierung/Highlight **„Schärfstes Gesicht“**; kompakte, WCAG-AA-kontrastreiche Status-Badges an den Kacheln (grünes Auge = scharf & offen, bernsteinfarben = blinzelt, rot = Augen zu).
3. **1-Klick-Augen-Zoom (`Shift+z`) & Gesichts-Folgen (`Shift+f`):**
   - In `ViewerStore`:
     - `faceFollow = signal(false)` (`toggleFaceFollow()`).
     - `zoomToEye(normX, normY)` (nutzt `toggleActualAtNormalized` / neues `focusNormalizedAtActual(x, y)` ohne bei erneutem Aufruf wegzuzoomen, wenn ein anderes Auge gewählt wird!).
   - Aktion `viewer.zoomNextEye` (`Shift+z`): lädt (falls noch nicht im Cache) `analyzePortraitQuality` für das aktuelle Foto und springt im 100-%-Zoom der Reihe nach durch `faces[].bestEye` (sortiert nach Schärfe absteigend); nach dem letzten Auge zurück auf `fit`.
   - Bei aktivem `faceFollow()` + aktivem 100-%-Zoom: beim Blättern (`viewer.next` / `viewer.prev`) automatisch auf `primaryEye` des neuen Fotos zentrieren (mit sauberem Fallback auf Bildmitte, wenn kein Gesicht erkannt wurde).

### 2.3 Frontend: Vergleichsansicht für 2–4 Fotos (`E48`)

1. **Komponente `src/app/features/viewer/compare-view.{ts,html,css,spec.ts}`** (Standalone, `OnPush`, Signals):
   - Öffnet als Overlay über dem Raster/Viewer für **2 bis 4 Fotos** (aus `SelectionStore`, oder aktuelles + nächstes Foto wenn nur 1 Foto markiert ist).
   - Layout: 2 Fotos = 2 Spalten (`1fr 1fr`), 3–4 Fotos = `2×2`-Raster; responsive ohne Überlauf.
   - **Synchrones Zoomen & Schwenken:**
     - Umschalter **„Synchron“** (Standard an) + **„100 % Augen-Zoom“** (zentriert jedes der 2–4 Fotos individuell auf sein eigenes `primaryEye`, damit auch leicht verschobene Köpfe exakt auf Augenhöhe nebeneinander stehen!).
     - Ziehen oder Zoomrad auf einer Kachel verschiebt/skaliert bei aktivem Sync alle Kacheln gemeinsam.
   - **Direkte Culling-Steuerung pro Kachel & per Tastatur:**
     - Aktive Fokus-Kachel (Klick oder `←`/`→`/`Tab`), direkte Bewertung `1–5` (Sterne), `6–9` (Farbe), `x` (Ablehnen) und Button **„Aus Vergleich entfernen“** (bis der Gewinner übrig bleibt → Klick auf „Im Viewer öffnen“ / `Enter`).
     - Zeigt pro Kachel Dateiname (per `textContent`!), Schärfe-Score, Blinzel-Status und aktuelle Sterne/Abgelehnt-Markierung.
2. **Aktionskatalog, Keymaps & `Esc`-Kette (`A33`, `E56`):**
   - Neue Aktionen in `action-catalog.ts` + `action-catalog.de.ts`:
     - `photos.compareSelected` (Grid: `c`, Global/Viewer: `n`)
     - `photos.analyzeEyes`
     - `viewer.zoomNextEye` (Viewer: `Shift+z`)
     - `viewer.toggleFaceFollow` (Viewer: `Shift+f`)
   - `esc-step.ts`: neuen Schritt `'compare'` vor `'viewer'` ergänzen (und in `esc-step.spec.ts` testen), sodass `Esc` die Vergleichsansicht sauber schließt.
   - Neue CSS-Tokens (z. B. `--pc-eye-sharp`, `--pc-eye-warn`, `--pc-eye-closed`) in **beiden** Themes (`dark` & `light`) in `src/styles.css` ergänzen (`theme.spec.ts` WCAG-AA grün!).

---

## 3. Pflicht-Tests & Abschluss-Gate

1. **Rust:**
   - `detect/quality.rs`: Unit-Tests für EAR-Formel (offen vs. blinzelt vs. geschlossen), Laplacian-Schärfe (scharfe synthetische Kante > weichgezeichnete Kante), Determinismus, keine Panics/NaN bei Rand-BBoxes.
   - `app.rs` & `server/src/api.rs`: `analyze_portrait_quality` funktioniert unter `PC_WRITABLE=false`, verändert keine Originaldateien (`A46`), liefert `501` ohne `face-detect`, deckelt > 200 IDs sauber ab.
   - `mcp/src/tests.rs`: Read-Only-Prüfung und Schema-Prüfung für `analyze_portrait_quality`.
   - `write_guard.rs` bleibt unverändert grün.
2. **Frontend:**
   - `compare-view.spec.ts`: 2–4 Fotos laden, synchroner 100-%-Augen-Zoom, Stern/Abgelehnt auf fokussierter Kachel, Kachel entfernen, `Esc` schließt Vergleich.
   - `viewer.spec.ts` / `viewer.store.spec.ts`: `Shift+z` (Augen-Zyklus) & `Shift+f` (Gesichts-Folgen beim Blättern).
   - `keymap.spec.ts`, `catalogs.spec.ts`, `theme.spec.ts`, `esc-step.spec.ts`, `sidecar-api.spec.ts` alle grün.
3. **Abschluss-Gate:**
   - M1 in `prompts/011-portrait-workflow-pro.plan.md` abhaken (`- [x] M1`).
   - `pnpm format && cargo fmt --manifest-path src-tauri/Cargo.toml -p photo-commander -p photo-commander-server -p photo-commander-mcp && pnpm check` vollständig grün.
   - Sauberer Conventional Commit: `feat(culling): implement M1 eye sharpness, blink check, eye-zoom & compare view` (**kein `git push`!**).
