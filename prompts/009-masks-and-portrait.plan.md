# Umsetzungsplan 009: Generische Masken, lokale Zahnaufhellung & MCP

> **Design-Spec:** [`009-masks-and-portrait.design.md`](009-masks-and-portrait.design.md) (`A63–A70`, `E35–E40`).
> **Bestehende Basis:** Photo Commander `v1.2.0` (`docs/architecture.md`, `CLAUDE.md`, `002-lightroom-evolution.design.md`).
> Jeder Meilenstein liefert ein eigenständig nutzbares, getestetes Inkrement und schließt mit grünem `pnpm check` ab.

---

## 1. Meilensteine & Abhängigkeiten

```mermaid
flowchart LR
  M1["M1: Generische Masken- & Oklab-Engine (Rust + WebGL2 + Golden-Vektoren)"] --> M2["M2: Smart-Seed-Zahndetektor (Rust) & MCP-Tool"]
  M1 --> M3["M3: Editor-UI Masken & Bühnen-Overlay"]
  M2 --> M3
  M2 --> M4["M4: Vollautomatisches Zero-Click Face/Landmark + Sclera (tract-onnx)"]
  M3 --> M4
```

| # | Titel | Inhalt | Nutzbares Ergebnis | Gate |
|---|---|---|---|---|
| **M1** | **Masken- & Oklab-Engine** | `edit/oklab.rs` (`neutralize`), `edit/mask.rs` (SDF für `polygon`, `brush`, `radial`, `linear` + `OklabRange` + BBox-Clipping), `TypedOp::Masked` & `TypedOp::Neutralize` in `ops.rs`/`edit/mod.rs`, Schema-Update `sidecar-v1.schema.json`, WebGL2 Multi-Pass-Maske + Maskencache + Overlay-Shader in `gl-pipeline.ts`, Canvas2D-Fallback, neue Golden-Vektoren in `tests/edit-vectors.json` | Jede maskierte Bearbeitung inkl. Oklab-Entgelbung rendert pixelidentisch (≤ 1/255) in Thumbnails, 60-fps-WebGL2-Vorschau und 61-MP-Export | `pnpm check` grün |
| **M2** | **Lokaler Smart-Seed-Detektor & MCP** | `image/detect/teeth_seed.rs` (100 % pures Rust, 0 neue Crates: ROI, Seed-Snap, Oklab-3-Klassen-Trennung, Region Growing, Closing, Kontur + Douglas-Peucker, automatische Kalibrierung von `l.min`, `a.max`, `floorB`), `detect_portrait_masks` in `AppCore`, `commands.rs`, `server/src/api.rs`, `mcp/src/tools.rs`, Frontend-API + Fakes | 1-Klick-Zahnerkennung läuft lokal in < 15 ms in Desktop, Server und **bereits per MCP** (Agent übergibt Seed, Rust liefert kalibrierte Maske) | `pnpm check` + MCP-Tests grün |
| **M3** | **Editor-UI „Masken“ & Bühnen-Overlay** | `editor.store.ts` & `action-chain.logic.ts` (Masken-CRUD, `maskOverlayVisible`, Werkzeugmodus, Undo/Redo), Sektion „Masken“ in `editor-panel`, `mask-panel` (spezialisierte 3-Regler-Ansicht für `role: "teeth"` + generische Regler & Range-Gates), `mask-overlay` auf der Bühne (Seed-Klick, `+`/`-`-Pinsel, Radial/Verlauf), Keymaps (`m`, `o`, `Shift+o`, `,`, `.`), `esc-step.ts`, DE/EN-Texte, Theme-Tokens, `action-chain.ts` | Kompletter interaktiver Workflow in Photo Commander: `+ Zähne` → 1 Klick → natürliche Aufhellung, Masken-Overlay `O`, Nachpinseln, Vorher/Nachher, Export | `pnpm check` + Sichtprüfung am Kerzenlicht-Beispielbild |
| **M4** | **Zero-Click Auto-Erkennung (`tract-onnx`)** | Vorab-Spike (Modellwahl, Lizenz, Opset, Geschwindigkeit, Docker-Build), `image/detect/faces.rs` hinter Feature `face-detect` (UltraFace + Facial-Landmarks → innere Lippenkontur + Sclera-Referenz → Stufe-B-Verfeinerer), `detect_portrait_masks` ohne `seeds`, 1-Klick-Button „Auto-Erkennen“ im Editor + Gruppenfoto-Regionen, `pnpm notices`, `docs/mcp*.md` & `docs/architecture.md` | Vollautomatisches „Zähne erkennen“ ohne Klick für Einzel- und Gruppenfotos in Desktop, Server, Docker und MCP — 100 % lokal, offline und C++-frei | `pnpm check` + `docker/smoke-test.sh` grün |

---

## 2. Verbindliche Regeln für alle Meilensteine

1. **Ein Kern, drei Hüllen (`A2`):** Bildmathematik und Detektion gehören ausschließlich in `pc_lib`; `commands.rs`, `server/src/api.rs` und `mcp/src/tools.rs` delegieren nur.
2. **Originale unveränderlich (`A46`):** `write_guard.rs` bleibt streng; `detect_portrait_masks` ist strikt Read-Only (`A69`).
3. **DTO-Synchronität:** Jede Änderung in `src-tauri/src/model.rs` / `error.rs` wird zeitgleich in `src/app/core/**.models.ts` / `fs-error.ts` samt Unit-Test gespiegelt.
4. **WebGL2/Rust-Parität (`A54`):** Keine Abweichung > 1/255 gegenüber `tests/edit-vectors.json`; GLSL ES 3.00 Float-Literale immer über `glslFloat()`.
5. **UI-Regeln:** Angular 22 (zoneless, Signals, `OnPush`, Standalone, `inject()`), Tokens in `src/styles.css` für `dark` und `light` (WCAG-AA-Kontrasttest!), Texte in `*-texts.ts` + `*-texts.de.ts`, Aktionen im `action-catalog.ts` + `keymap.base.json`.
6. **C++-freier Build & Lizenzen:** Keine C/C++-Abhängigkeiten im `Dockerfile`; ab M4 alle neuen Crates und ONNX-Modell-Lizenzen per `pnpm notices` prüfen.
7. **Qualitäts-Gate:** Nach jedem Meilenstein `pnpm check` vollständig grün; kein `git push` ohne Freigabe.

---

## 3. Modul-Übersicht (Neu & Erweitert)

| Bereich | Neue Module | Erweiterte Bestandsmodule |
|---|---|---|
| **Schemas & Doku** | `prompts/009-masks-and-portrait.{design,plan}.md` | `docs/schemas/sidecar-v1.schema.json`, `docs/architecture.md`, `docs/mcp*.md`, `tests/edit-vectors.json`, `THIRD-PARTY-NOTICES.txt` |
| **Rust: Edit-Engine** | `src-tauri/src/image/edit/oklab.rs`, `src-tauri/src/image/edit/mask.rs` | `src-tauri/src/image/edit/{mod,ops,color}.rs` |
| **Rust: Detektion & Core** | `src-tauri/src/image/detect/{mod,teeth_seed,faces}.rs` | `src-tauri/src/{model,error,app,commands}.rs`, `src-tauri/server/src/api.rs`, `src-tauri/mcp/src/{tools,tests}.rs`, `src-tauri/Cargo.toml` |
| **Angular: Core & Testing** | – | `src/app/core/sidecar/{sidecar.models,sidecar-api}.ts`, `src/app/core/errors/fs-error*.ts`, `src/app/core/actions/{action-catalog*,keymap.base.json}`, `src/testing/fake-sidecar-api.ts` |
| **Angular: Editor & Bühne** | `src/app/features/editor/mask-panel.*`, `src/app/features/editor/mask-overlay.*` | `src/app/features/editor/{edit-math,gl-pipeline,canvas-pipeline,action-chain.logic,action-chain,editor.store,editor-panel,editor-texts*}.*`, `src/app/features/viewer/viewer.*`, `src/app/features/shell/esc-step.ts`, `src/styles.css` |

---

## 4. Querschnitts-Testmatrix

| Invariante | Geprüft in |
|---|---|
| **Pixelidentität Rust ↔ WebGL2 ↔ Canvas2D** für `neutralize`, `polygon`, `brush` (`add`/`subtract`), `radial`, `linear`, `invert`, `OklabRange` (≤ 1/255) | M1 (`tests/edit-vectors.json`, `gl-pipeline.spec.ts`, `edit-math.spec.ts`) |
| **Kerzenlicht-Natürlichkeit:** Warmer Gelbstich wird gedämpft, ohne neutrales Grau/Blau zu erzeugen; dunkle Fugen (`L < l.min`) und rote Lippen (`a > a.max`) bleiben unverändert | M1 (Golden-Vektor), M2 (Detektor-Kalibrierung), M3 (Sichtprüfung) |
| **Forward-Compat (`A50`):** Unbekannte Sub-Ops in `masked.ops` überleben Roundtrip; verbotene Sub-Ops (`crop`, `rotate`, `flip`, verschachteltes `masked`) werden mit `InvalidSidecar` abgewiesen | M1 (`ops.rs` Tests) |
| **Performance & Budget (`A17`, `A67`):** BBox-Clipping bearbeitet bei lokalem Polygon < 5 % der Pixel; kein OOM bei 61 MP; WebGL2 hält Masken-FBO im Cache bei Slider-Drag | M1 (Rust Benchmark/Test), M3 (WebGL2 Spec) |
| **Smart-Seed-Robustheit:** Seed knapp auf Zahnfuge snapt auf Schmelz; Ergebnis-Polygon hat 3..=64 gültige Punkte; `l.min`, `a.max`, `floorB` in plausiblen Grenzen | M2 (`teeth_seed.rs` Unit- & Foto-Tests) |
| **MCP Read-Only & Write-Workflow (`A60`, `A69`):** `detect_portrait_masks` funktioniert ohne `--writable`; `update_edit_ops` + `get_photo_preview` rendert maskierte Retusche korrekt; Originale bleiben unverändert | M2, M4 (`mcp/src/tests.rs`) |
| **Tastatur & Barrierefreiheit:** Keine Keymap-Konflikte (`m`, `o`, `Shift+o`, `,`, `.`), `Esc`-Kette schließt `maskTool` zuerst, DE/EN-Kataloge vollständig, WCAG AA für Overlay-Tokens | M3 (`keymap.spec.ts`, `esc-step.spec.ts`, `catalogs.spec.ts`, `theme.spec.ts`) |
| **C++-freier Container-Build & Lizenzen:** `docker build` + `docker/smoke-test.sh` + `pnpm notices:check` grün | M4 |

---

## 5. Risiken & Gegenmaßnahmen

| Risiko | Gegenmaßnahme |
|---|---|
| **GLSL-Uniform-Limits bei vielen Pinselpunkten/Polygonen** | Multi-Pass-Masken-Akkumulation (`R8`-FBO) in Chunks à max. 64 Punkten pro Draw-Call (`A67`) statt eines monolithischen Shaders. |
| **Unterschiedliche Rundung von `cbrt`/Oklab zwischen Rust und GPU** | Oklab-Testvektoren (inkl. HDR `> 1.0`, dunkle Fugen, gesättigte Lippen) direkt in `tests/edit-vectors.json`; `pow(max(x, 0.0), 1.0 / 3.0)` in GLSL gegen `f32::cbrt` in Rust geprüft. |
| **Smart-Seed wächst bei extrem ähnlicher Haut-/Zahnfarbe über den Mund hinaus** | Harte ROI-Obergrenze, Flächenlimit relativ zum ROI, Gradienten-Stopp auf $\Delta a$ und jederzeitiges Nachbessern per `-`-Pinsel in M3. |
| **ONNX-Opset-Inkompatibilität oder zu große Modelle in `tract-onnx` (M4)** | Verpflichtender Vorab-Spike zu Beginn von M4 mit konkretem Benchmark (Binary-Größe, Latenz auf x86 & ARM, Genauigkeit an `_demo/Hochzeit/`), bevor Code in `pc_lib` landet; Cargo-Feature `face-detect` erlaubt saubere Trennung. |
| **Kollision mit bestehenden Viewer-Kürzeln (`[`/`]` Drehen, `b` Sidebar)** | Bereits gegen `keymap.base.json` geprüft: `m`, `o`, `Shift+o`, `,`, `.` sind komplett frei. |

---

## 6. Fortschritt

- [x] M1: Generische Masken- & Oklab-Engine (Rust + WebGL2 + Golden-Vektoren)
- [x] M2: Lokaler Smart-Seed-Zahndetektor (Rust) & MCP-Tool `detect_portrait_masks`
- [x] M3: Editor-UI „Masken“ & interaktives Bühnen-Overlay
- [ ] M4: Vollautomatische Zero-Click Gesicht-/Zahnerkennung (`tract-onnx`) & Sclera-Referenz
