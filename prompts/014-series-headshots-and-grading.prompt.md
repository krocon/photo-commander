# Prompt 014 (M3): Serien-Workflow – Auto-Headshot-Framing, Serien-Angleichung & 3-Wege Color Grading

> **Meilenstein 3** aus [`011-portrait-workflow-pro.plan.md`](011-portrait-workflow-pro.plan.md).
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `prompts/011-portrait-workflow-pro.design.md` (`A83–A85`, `E53–E56`, §3.5, §4.4)
> - Bestandscode: `src-tauri/src/image/detect/{mod,faces,beauty}.rs`, `src-tauri/src/image/edit/{mod,ops,color,geometry}.rs`, `src-tauri/src/{app,model,commands,lib}.rs`, `src-tauri/server/src/api.rs`, `src-tauri/mcp/src/{tools,tests}.rs`, `src/app/features/editor/{edit-math,gl-pipeline,canvas-pipeline,action-chain.logic,editor.store,editor-panel,portrait-panel,editor-texts*}.*`, `tests/edit-vectors.json`.

---

## 1. Ziel

Mache Photo Commander zur rasend schnellen Serien-Maschine für Business-Headshots, Kita/Schule und Hochzeiten:

1. **Auto-Headshot-Framing & Augen-Begradigung (`A83`, `E53`):** Ein Klick richtet die Augen waagerecht aus und setzt konsistente Ausschnitte (*LinkedIn 1:1*, *Social 4:5*, *Print 2:3*, *Passbild*) einzeln oder über 30+ Fotos im Batch.
2. **Serien-Angleichung („Match Exposure & Skin“, `A84`, `E54`):** Überträgt Belichtung und Hautton-Weißabgleich eines Referenz-Porträts konsistent auf beliebig viele Folgefotos derselben Serie.
3. **3-Wege Color Grading (`op: "colorGrading"`, `A85`, `E55`):** Interaktive Farbräder für **Schatten / Mitten / Lichter** (+ Balance & Blending) mit exakter Pixelparität (`≤ 1/255`) in Rust, WebGL2 und Canvas2D.

---

## 2. Anforderungen im Detail

### 2.1 Auto-Headshot-Framing (`src-tauri/src/image/detect/framing.rs`, `A83`)

1. **Neue DTOs (`model.rs` ↔ `sidecar.models.ts`):**
   - `HeadshotPreset`: `Square1x1 | Portrait4x5 | Classic2x3 | Passport` (`"square1x1" | "portrait4x5" | "classic2x3" | "passport"`).
   - `HeadshotFramingRequest`:
     - `scan_id: String`, `photo_ids: Vec<String>` (max. `200`)
     - `preset: HeadshotPreset`
     - `eye_line: f32` (Default `0.36`, Bereich `0.25..=0.50` = vertikale Zielposition der Augenlinie)
     - `face_scale: f32` (Default `0.34`, Bereich `0.18..=0.55` = Zielbreite des Gesichts relativ zur Crop-Breite)
     - `straighten: bool` (Default `true`, nutzt `roll_rad` aus `extract_faces()`, geclampt auf `±15°`)
     - `dry_run: Option<bool>` (bei `true` strikt Read-Only: berechnet nur den vorgeschlagenen `EditOp::Crop`, schreibt nichts!).
   - `HeadshotFramingResult`: `applied: usize`, `skipped: usize`, `items: Vec<ItemState>`, `suggested_ops: Vec<(String, EditOp)>` (oder Map/Vec `{ photoId, cropOp }`).
2. **Deterministische Crop-Berechnung (`detect/framing.rs`):**
   - Nutzt das prominenteste (größte) Gesicht aus `extract_faces()`.
   - Berechnet aus Augenmittelpunkt, `faceWidth`, `rollRad` und Ziel-Seitenverhältnis das exakt eingepasste `op: "crop"` (`x, y, width, height, angle, aspect`) — garantiert vollständig innerhalb `[0, 1] × [0, 1]` ohne schwarze Ecken (Inscribe-Korrektur bei `angle != 0`).
   - Fügt die `crop`-Op kanonisch ein (ersetzt ggf. bestehende `crop`-Op, erhält alle übrigen Ops).
3. **Ein Kern, drei Hüllen:**
   - `AppCore::apply_headshot_framing(&self, req)`: bei `dry_run == true` Read-Only; sonst `require_writable()` + atomares `save_sidecar` (`write_guard.rs` bleibt unverändert streng).
   - Tauri Command `apply_headshot_framing`, HTTP `POST /api/apply_headshot_framing` (403 bei `PC_WRITABLE=false` ohne `dryRun`), MCP: als optionale Erweiterung in `batch_apply_ops` (`headshotFraming: { preset, eyeLine, faceScale, straighten }`) — hält die MCP-Tool-Liste übersichtlich!

### 2.2 Serien-Angleichung („Match Exposure & Skin“, `src-tauri/src/image/detect/series_match.rs`, `A84`)

1. **Neue DTOs (`model.rs` ↔ `sidecar.models.ts`):**
   - `SeriesMatchRequest`:
     - `scan_id: String`
     - `reference_photo_id: String`
     - `target_photo_ids: Vec<String>` (max. `200`, Referenz wird automatisch übersprungen)
     - `match_exposure: bool` (Default `true`)
     - `match_white_balance: bool` (Default `true`)
     - `strength: f32` (`0.0..=100.0`, Default `85.0`)
   - `SeriesMatchResult`: `applied: usize`, `skipped: usize`, `items: Vec<ItemState>`.
2. **Algorithmus (`detect/series_match.rs`):**
   - Rendert die 1600-px-Vorschau des Referenzfotos **inkl. seiner aktiven Ops** (`apply_ops`), extrahiert via `extract_faces()` die resultierende Wangen-Haut-Referenz `(L_ref, a_ref, b_ref)` (Fallback ohne Gesicht: zentrale 50-%-Bildregion-Median-Luminanz/Chroma, damit es auch bei Halbprofilen robust bleibt; bei `0` Gesichtern im Ziel kann sauber übersprungen oder optional gematcht werden — konsistent melden via `skipped`).
   - Für jedes Zielbild: misst `(L_cur, a_cur, b_cur)` nach dessen bisherigen Ops (ohne alte `seriesMatch`-Anpassung), berechnet geschlossene Korrektur-Deltas:
     - `ev_delta = clamp(log2(L_ref_lin / L_cur_lin) * (strength / 100), -2.0, 2.0)`
     - `temp_delta` / `tint_delta` aus `(b_ref - b_cur)` / `(a_ref - a_cur)` (geclampt auf `±45`)
   - Aktualisiert bzw. ergänzt `exposure` und `whiteBalance` sauber und atomar via `save_sidecar` (`require_writable()`).
3. **Drei Hüllen:**
   - `AppCore::match_series_look`, Tauri Command `match_series_look`, HTTP `POST /api/match_series_look` (`403 read_only` bei `PC_WRITABLE=false`), MCP via optionalem `seriesMatch`-Block in `batch_apply_ops`.

### 2.3 3-Wege Color Grading (`op: "colorGrading"`, `A85`, `E55`)

1. **Schema & Validierung (`ops.rs`, `sidecar-v1.schema.json`, `sidecar.models.ts`):**
   - `ColorGradeZone { hue: f32 /* 0..=360 */, sat: f32 /* 0..=100 */, lum: f32 /* -100..=100 */ }`.
   - `ColorGradingParams { shadows: ColorGradeZone, midtones: ColorGradeZone, highlights: ColorGradeZone, balance: f32 /* -100..=100 */, blending: f32 /* 0..=100 */ }`.
   - Erlaubt als Top-Level-Op und in `masked.ops`. Identität (alle `sat == 0 && lum == 0`) ist neutral (`isNeutralParams`).
2. **Engine-Implementierung & Pixelparität (`A54`):**
   - Rust: `src-tauri/src/image/edit/color_grading.rs` exakt nach Design `011` §4.4 (glatte $C^1$-Luminanzgewichte, Oklab-Shift mit Highlight-/Schwarzpunkt-Rolloff).
   - WebGL2 (`gl-pipeline.ts`, `glslFloat()`) und Canvas2D (`edit-math.ts`, `canvas-pipeline.ts`) exakt identisch.
   - **Mindestens 3 neue Golden-Vektoren** in `tests/edit-vectors.json`:
     1. `color_grading_teal_orange` (kühle Schatten + warme Mitten/Lichter)
     2. `color_grading_balance_shift` (Balance `-60`, Blending `80`, Luminanz-Shifts)
     3. `color_grading_identity` (alle Sättigungen/Luminanzen `0` → exakt 0 Abweichung)
   - Rust + Frontend Tests bestätigen Abweichung **≤ 1/255**.
3. **Frontend-UI (`E53`, `E54`, `E55`, `E56`):**
   - **Color-Wheel-Komponente `src/app/features/editor/color-wheel.{ts,html,css,spec.ts}`:**
     - Interaktives rundes Farbrad (SVG/Canvas-Konus, Maus-Drag + Touch + Tastatur-Pfeiltasten für `hue`/`sat`, Doppelklick setzt Zone zurück), kompakter Luminanz-Regler darunter; barrierefrei (`role="slider"` / ARIA-Beschreibung, `:focus-visible`).
   - Neue einklappbare Sektion **„Color Grading“** (`Shift+k`, `editor.colorGrading`) in `editor-panel.html` mit 3 Rädern (*Schatten*, *Mitten*, *Lichter*) + *Balance* + *Übergang* (*Blending*).
   - **Auto-Headshot-Framing (`Shift+a`, `editor.autoHeadshot`):** Kompakter Abschnitt im Porträt-/Geometrie-Panel mit 4 Preset-Chips (*1:1 LinkedIn*, *4:5 Social*, *2:3 Print*, *Passbild*), Augenhöhe-Regler, „Anwenden“ und „Auf Auswahl anwenden (N Fotos)“.
   - **Serien-Angleichung:** Zwei klare Aktionen im Porträt-Panel & Aktionskatalog (`editor.setSeriesReference`, `editor.matchSeriesLook`) mit Anzeige des gemerkten Referenzbild-Namens (per `textContent`!) und Ergebnis-Hinweis (*N Fotos angeglichen, M übersprungen*).
   - Vollständige DE + EN Texte, Fakes in `src/testing/fake-sidecar-api.ts`, konfliktfreie Keymaps (`Shift+a`, `Shift+k`).

---

## 3. Pflicht-Tests & Abschluss-Gate

1. **Rust:**
   - `detect/framing.rs`: Tests für alle 4 Presets, Roll-Begradigung, Inscribe-Clamp innerhalb `[0, 1]`.
   - `detect/series_match.rs`: Test beweist, dass ein um `-1.0 EV` unterbelichtetes Zielbild durch `match_series_look` messbar an die Referenz-Luminanz herangeführt wird; Original bleibt unverändert (`A46`).
   - `edit/color_grading.rs`: Identität = 0, Extremwerte ohne NaN/Inf, Golden-Vektoren grün.
   - `server/src/api.rs` & `mcp/src/tests.rs`: Read-Only (`403 read_only`) & Writable-Tests für `apply_headshot_framing` und `match_series_look` (und `batch_apply_ops`-Erweiterungen).
   - `commands.rs`: `command_rules`-Zähler aktualisiert; `write_guard.rs` & `pnpm rust:server` grün.
2. **Frontend:**
   - `color-wheel.spec.ts`, `edit-math.spec.ts` (neue Color-Grading-Vektoren ≤ 1/255), `portrait-panel.spec.ts` (Auto-Headshot & Serien-Angleichung), `sidecar-api.spec.ts`, `keymap.spec.ts`, `catalogs.spec.ts`, `theme.spec.ts`.
3. **Abschluss-Gate:**
   - M3 in `prompts/011-portrait-workflow-pro.plan.md` abhaken (`- [x] M3`).
   - `pnpm format && cargo fmt --manifest-path src-tauri/Cargo.toml -p photo-commander -p photo-commander-server -p photo-commander-mcp && pnpm check` vollständig grün.
   - Sauberer Conventional Commit: `feat(portrait): implement M3 auto-headshot framing, series look matching & 3-way color grading` (**kein `git push`!**).
