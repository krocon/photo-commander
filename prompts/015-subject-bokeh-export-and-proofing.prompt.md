# Prompt 015 (M4): Motiv-Freistellung (`portraitBokeh`), Export-Profile + Wasserzeichen, Unraid-Proofing & Doku/Docker

> **Meilenstein 4 (Abschluss)** aus [`011-portrait-workflow-pro.plan.md`](011-portrait-workflow-pro.plan.md).
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `prompts/011-portrait-workflow-pro.design.md` (`A86–A88`, §3.6, §4.5, §5)
> - Bestandscode: `src-tauri/src/image/detect/{mod,models}.rs`, `src-tauri/src/image/edit/{mod,ops,mask,smooth}.rs`, `src-tauri/src/{export_hub,export_writer,presets,write_guard,app,model,commands,lib}.rs`, `src-tauri/server/src/{config,guard,api,images,server,web}.rs`, `src-tauri/mcp/src/{tools,tests}.rs`, `scripts/notices.mjs`, `Dockerfile`, `docker/smoke-test.sh`.

---

## 1. Ziel

Runde Photo Commander zur vollständigen End-to-End-Plattform für Porträtfotografen ab — vom Freistellen über professionelle Export-Profile mit Wasserzeichen bis zur sicheren Kunden-Auswahl direkt über das Unraid-NAS:

1. **Lokale Motiv-/Hintergrund-Trennung & `op: "portraitBokeh"` (`A86`):** Hintergrund abdunkeln („Subject Pop“), entsättigen und kantenbewusst weichzeichnen (1 kleines Apache-2.0/MIT ONNX-Modell in `tract-onnx`, 0 C/C++).
2. **Export-Profile & reines Rust-Wasserzeichen (`A87`):** Gespeicherte Zielprofile unter `<config>/export-profiles/` inkl. optionaler Ausgabeschärfe und reinem Rust-Text-Wasserzeichen.
3. **Gehärteter Unraid-Kunden-Proofing-Modus (`A88`):** Eigene, stark isolierte Kunden-Auswahl-Ansicht (`PC_PROOFING=true` + Pflicht-Passwort `PC_PROOFING_PASSWORD`), strikt ohne Schreibzugriff auf `/photos` und ohne Original-Download.
4. **Vollständiger Doku- & Docker-Abschluss:** `docs/architecture.md` (`A79–A88`), `docs/server*.md`, `docs/unraid*.md`, `docs/mcp*.md`, `docs/schemas/sidecar-v1.schema.json`, `THIRD-PARTY-NOTICES.txt` (`pnpm notices`) und `docker build && docker/smoke-test.sh`.

---

## 2. Anforderungen im Detail

### 2.1 Motiv-/Hintergrund-Trennung & `op: "portraitBokeh"` (`A86`)

1. **Kompaktes lokales Segmentierungsmodell (`src-tauri/src/image/detect/subject.rs`):**
   - Binde genau **ein** kompaktes, permissiv lizenziertes ONNX-Modell (z. B. MediaPipe Selfie Segmentation ~250 KB–3 MB, **Apache-2.0**; Lizenzdatei sauber neben dem Modell ablegen und in `scripts/notices.mjs` + `pnpm notices` aufnehmen!).
   - Läuft hinter dem bestehenden Cargo-Feature `face-detect` in reinem Rust (`tract-onnx`, 0 C/C++); bei `--no-default-features` (`pnpm rust:server`) sauberer `501 detection_unavailable`-Fallback.
   - `MaskTarget::Subject` & `MaskTarget::Background` (und `MaskTarget::PortraitBokeh`): erzeugen aus der weichen Segmentierungs-Matte eine kompakte, deterministische `grid`-Matte (`w, h ∈ 16..=64`, Base64-R8, max. `4096 B` JSON) bzw. `portraitBokeh`-Op — strikt Read-Only (`A69`).
2. **`op: "portraitBokeh"` (`src-tauri/src/image/edit/bokeh.rs`, `ops.rs`, WebGL2 & Canvas2D, `A54`):**
   - Top-Level-Op (verboten in `masked.ops`): `blur: 0..=100`, `radius: 0.5..=8.0`, `bg_exposure: -2.0..=1.0`, `bg_saturation: -100..=100`, `edge_feather: 0..=1`, `matte: { w: 16..=64, h: 16..=64, alpha: String /* base64 */ }`.
   - Vordergrund-bewusster, separabler Hintergrund-Blur exakt nach Design `011` §4.5 (nutzt den 4-Slot-FBO-Pool aus `A76`, `glslFloat()`), verhindert Halo-/Farb-Bluten vom Motiv in den Hintergrund, gefolgt von `bgExposure` und `bgSaturation` gewichtet nach `1 - alpha`.
   - **Mindestens 3 neue Golden-Vektoren** in `tests/edit-vectors.json` (`portrait_bokeh_blur_and_pop`, `portrait_bokeh_foreground_invariant`, `portrait_bokeh_identity`) mit Parität **≤ 1/255** über Rust, WebGL2 und Canvas2D.
3. **Frontend-UI:**
   - Im Porträt-Profi-Panel & Bearbeiten-Reiter: Button **„Hintergrund freistellen“** + 4 klare Regler (*Hintergrund-Unschärfe*, *Radius*, *Hintergrund-Belichtung*, *Hintergrund-Sättigung*) + Overlay-Vorschau.

### 2.2 Export-Profile & reines Rust-Wasserzeichen (`src-tauri/src/export_profiles.rs`, `src-tauri/src/image/watermark.rs`, `A87`)

1. **Export-Profile (`<config>/export-profiles/<slug>.json`):**
   - Schema analog `presets.rs` (`<config>` ausschließlich — `A38`! Keine Schreibrechte im Foto-Ordner erforderlich!).
   - Mitgelieferte Default-Vorlagen (read-only built-ins + eigene speicher-/löschbare Profile):
     - *Web / Social (2048 px, JPEG 88, sRGB, leichte Ausgabeschärfe)*
     - *Print (Originalgröße, 16-Bit TIFF, Original-Farbraum)*
     - *Kunden-Vorschau (1600 px, JPEG 82, sRGB + Wasserzeichen)*
   - `ExportRequest` in `model.rs` & `export.models.ts` um optionales `output_sharpen: Option<f32>` (`0..=100`) und `watermark: Option<WatermarkSpec>` (`text: String` ≤ 80 Zeichen, `position: BottomRight | BottomLeft | Center | Tiled`, `opacity: 5..=100`, `scale: 0.5..=2.0`) erweitern.
2. **Reines Rust-Wasserzeichen (`src-tauri/src/image/watermark.rs`, `A41`):**
   - 100 % pures Rust, 0 C/C++, 0 System-Fonts nötig: kompakter eingebetteter permissiver Bitmap-/SDF-Vektor-Font (ASCII + Umlaute `ÄÖÜäöüß©·–`, sauber skaliert mit weichem Kontrast-Schatten für helle und dunkle Hintergründe).
   - Wird in `export_hub.rs` ausschließlich auf das temporäre Export-`WorkingImage` angewendet — niemals im Original, niemals im Sidecar!
3. **Frontend & MCP:**
   - Export-Dialog (`features/export/`) um Profil-Auswahl, Profil speichern/löschen und kompakten Wasserzeichen-Abschnitt (inkl. Live-Position-Auswahl) erweitern (DE + EN).
   - `export_photos` in MCP (`mcp/src/tools.rs`) um optionale `profile` / `watermark`-Parameter erweitern.

### 2.3 Gehärteter Unraid-Kunden-Proofing-Modus (`src-tauri/src/proofing_store.rs`, `src-tauri/server/src/proofing.rs`, `A88`)

1. **Konfiguration (`server/src/config.rs`, Fail Closed):**
   - `PC_PROOFING` (Default `false`, `true`/`false`/`1`/`0`).
   - `PC_PROOFING_PASSWORD` (Pflicht sobald `PC_PROOFING=true` — Start schlägt sonst mit klarer Fehlermeldung fehl!).
   - `PC_PROOFING_WATERMARK` (optionaler Text, z. B. `"PREVIEW · Studio Name"` — wird serverseitig auf ausgelieferte Proofing-Vorschauen gerendert!).
   - `PC_PROOFING_ROOTS` (optional: Teilmenge erlaubter Unterordner innerhalb `PC_PHOTOS_ROOTS`, Default = `PC_PHOTOS_ROOTS`, strikt über `LinkGuard` validiert).
2. **Speicher & `write_guard.rs`-Konformität (`src-tauri/src/proofing_store.rs`):**
   - Speichert Kunden-Auswahlen (`galleryId`, `photoId` → `{ favorite: bool, rating: 0..=5, comment: String ≤ 500 Zeichen, updatedAt }`) ausschließlich atomar via `fs_atomic::write_atomic` in `<config>/proofing/<galleryId>.json` (strict slug validation `^[a-z0-9_-]{1,64}$`).
   - In `write_guard.rs` dokumentiert freigeben (wie `presets.rs` — ausschließlich `<config>`, **niemals** Foto-Wurzeln!).
   - Zusätzlich: Fotograf kann im normalen Photo-Commander-UI (Desktop/Web) die eingegangenen Kunden-Favoriten einsehen / als Filter laden!
3. **HTTP-Endpunkte & isolierte Proofing-UI (`server/src/proofing.rs` + `src/app/features/proofing/`):**
   - Bei `PC_PROOFING=false`: alle `/proofing` und `/api/proofing/*`-Routen liefern hart `404`.
   - Bei `PC_PROOFING=true`:
     - Separates HTTP-Basic-Auth gegen `PC_PROOFING_PASSWORD` (unabhängig von `PC_PASSWORD` — Kunden kommen **niemals** in `/api/*` oder den Editor!).
     - Nur erlaubte Endpunkte: `GET /proofing`, `GET /api/proofing/galleries`, `GET /api/proofing/photos`, `GET /proofing/thumb/<id>`, `GET /proofing/preview/<id>` (max. `1600 px`, optional mit `PC_PROOFING_WATERMARK` eingebrannt, **kein** Original-Download, **keine** EXIF-GPS-/Dateipfad-Daten), `POST /api/proofing/pick` (Favorit + Kommentar ≤ 500 Zeichen, striktes Body-Limit).
     - Schlanke, mobile-freundliche Kunden-Auswahl-Ansicht (Angular-Route oder eigenständiger View unter `/proofing`): Raster + Großansicht, Herz-Button, kurzer Kommentar (`textContent`!), Zähler „12 Favoriten ausgewählt“, DE + EN, dark + light.

### 2.4 Doku-, Lizenz- & Docker-Abschluss

1. `pnpm notices` ausführen und prüfen, dass das neue Segmentierungsmodell samt Lizenz sauber in `THIRD-PARTY-NOTICES.txt` steht (`pnpm notices:check` grün).
2. Dokumentationen vollständig abgleichen:
   - `docs/architecture.md`: Entscheidungen **`A79–A88`** ergänzen.
   - `docs/schemas/sidecar-v1.schema.json`: alle neuen Ops (`lineHeal`, `skinTone`, `colorGrading`, `portraitBokeh`, `brushAutoMask`, `retouchRole`) unter `version: 1` validieren.
   - `docs/server.md` & `docs/server-de.md`: `PC_PROOFING`, `PC_PROOFING_PASSWORD`, `PC_PROOFING_WATERMARK`, `PC_PROOFING_ROOTS`.
   - `docs/unraid.md` & `docs/unraid-de.md`: Unraid-Hinweise für `PC_WRITABLE=true` (Edit-Modus) und optionales Kunden-Proofing (`PC_PROOFING`).
   - `docs/mcp.md` & `docs/mcp-de.md`: alle neuen Analyse-, Batch- und Export-Parameter dokumentieren.
3. **Docker-Build & Smoke-Test:**
   - `docker build -t photo-commander:dev . && docker/smoke-test.sh photo-commander:dev` ausführen (und im Smoke-Test sicherstellen, dass `/proofing` standardmäßig `404` liefert und der Foto-Ordner unverändert bleibt).

---

## 3. Pflicht-Tests & Abschluss-Gate

1. **Rust:**
   - `edit/bokeh.rs`: Golden-Vektoren grün, Vordergrund bleibt bei `alpha = 1` pixelgenau unverändert.
   - `image/watermark.rs`: Deterministischer Render-Test für ASCII + Umlaute, alle 4 Positionen, keine Out-of-Bounds-Panics auch bei Mini-Bildern (`32×32`).
   - `export_profiles.rs` & `proofing_store.rs`: Slug-Traversal-Tests, atomares Schreiben nur unter `<config>`, `write_guard.rs` bleibt streng grün!
   - `server/src/proofing.rs`:
     - `PC_PROOFING=false` → `/proofing` & `/api/proofing/*` geben `404`.
     - `PC_PROOFING=true` ohne `PC_PROOFING_PASSWORD` → Config-Validierung schlägt fehl (Fail Closed).
     - `PC_PROOFING=true` mit Passwort: Kunde kann nur `/proofing/*` mit `PC_PROOFING_PASSWORD` nutzen, erhält **401/403** auf normalen `/api/*`-Endpunkten, kann kein Original laden, und Favoriten/Kommentare lassen `/photos` bit-identisch unberührt (`A46`).
2. **Frontend:**
   - `edit-math.spec.ts` (neue `portraitBokeh`-Vektoren ≤ 1/255), `export-dialog.spec.ts` (Profile + Wasserzeichen), `proofing-view.spec.ts`, `catalogs.spec.ts`, `theme.spec.ts`.
3. **Abschluss-Gate:**
   - M4 in `prompts/011-portrait-workflow-pro.plan.md` abhaken (`- [x] M4`).
   - `pnpm format && cargo fmt --manifest-path src-tauri/Cargo.toml -p photo-commander -p photo-commander-server -p photo-commander-mcp && pnpm check` vollständig grün.
   - Sauberer Conventional Commit: `feat(portrait): implement M4 portraitBokeh, export profiles, watermark & Unraid client proofing` (**kein `git push`!**).
   - `docker build -t photo-commander:dev . && docker/smoke-test.sh photo-commander:dev` grün (`ok: photo-commander:dev`).
