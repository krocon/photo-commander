# Umsetzungsplan 010: Portrait- & Beauty-Retusche-Suite

> **Design-Spec:** [`010-portrait-retouch.design.md`](010-portrait-retouch.design.md) (`A71–A78`, `E41–E46`).
> **Bestehende Basis:** Photo Commander `v2.0.0` (inkl. `009-masks-and-portrait`, YuNet + MediaPipe FaceMesh 468 Landmarks in reinem Rust).
> Jeder Meilenstein liefert ein eigenständig nutzbares, getestetes Inkrement und schließt mit grünem `pnpm check` ab.

---

## 1. Meilensteine & Abhängigkeiten

```mermaid
flowchart LR
  M1["M1: FaceMesh-Kern & Augen aufhellen"] --> M2["M2: Pickel entfernen (spotHeal)"]
  M1 --> M3["M3: Haut glätten & Augenringe (skinSmooth)"]
  M3 --> M4["M4: Falten reduzieren (wrinkleReduce)"]
  M1 --> M5["M5: Gesichtskonturen (faceContour)"]
  M2 --> M6["M6: Schnelle Optimierung & Profi-Beauty + Batch/MCP"]
  M3 --> M6
  M4 --> M6
  M5 --> M6
```

| # | Titel | Inhalt | Nutzbares Ergebnis | Gate |
|---|---|---|---|---|
| **M1** | **FaceMesh-Kern & Augen aufhellen** | `faces.rs`-Refactor auf gemeinsames `extract_faces()` (`DetectedFace` mit 468 Landmarks, Sklera- & Hautton-Referenz), `detect/eyes.rs` (Auto & Seed für Sklera + Iris-Schwerpunkt), `MaskTarget::{Eyes, Iris}`, `DetectMasksResponse.suggestedOps`, `retouchRole` & fehlertolerantes `MaskRole` in `ops.rs`, Schema-Update, `+ Augen` + 4-Regler-UI in `mask-panel`, MCP-Update | 1-Klick-„Augen aufhellen“ (Augenweiß klären, Aufhellen, Iris-Klarheit, Lichtstimmung erhalten) für Einzel- & Gruppenfotos in Desktop, Server & MCP | `pnpm check` + MCP-Tests grün |
| **M2** | **Einzelne Pickel entfernen (`spotHeal`)** | `edit/heal.rs` (Oklab-2D-Ebenenabgleich `heal` + `clone`), `TypedOp::SpotHeal` in `ops.rs` + Schema, WebGL2 + Canvas2D + Golden-Vektoren, `detect/blemish.rs` (1-Klick Auto-Quelle + Auto-Pickel-Scan `MaskTarget::Blemishes`), interaktives Spot-Overlay auf der Bühne, Kürzel `q` / `Shift+q`, `Esc`-Kette, DE/EN-Texte, Tokens | Interaktives 1-Klick-Pickel-/Makel-Werkzeug (auch für Sensorflecken) mit verschiebbarer Quelle + optionaler Auto-Pickel-Scan | `pnpm check` + Parität `≤ 1/255` |
| **M3** | **Haut glätten & Augenringe (`skinSmooth` + `underEyes`)** | `edit/smooth.rs` (2-Band Cross-Bilateral-Frequenztrennung in Oklab + Poren-Erhalt + Glanz-Kontrolle), gepaddetes ROI-Clipping in `mask.rs`, WebGL2-FBO-Pool 3 → 4 Slots + Bilateral-Shader + Canvas2D + Golden-Vektoren, `detect/skin.rs` (`MaskTarget::{Skin, UnderEyes}` mit adaptivem Oklab-Hautton-Gate über alle Hauttypen & wangenkalibrierter Tränenrinne), `+ Haut` & `+ Augenringe`-UI | Natürliche Hautglättung ohne Wachspuppen-Effekt + gezielte Augenringe-Reduktion, einzeln feinjustierbar und nachpinselbar | `pnpm check` + Parität `≤ 1/255` |
| **M4** | **Falten reduzieren (`wrinkleReduce`)** | `edit/wrinkle.rs` (selektives Tal-Aufhellen / Auto-Micro-Dodge auf gemeinsamem Bilateral-Kern aus M3 + `depthProtect`), WebGL2 + Canvas2D + Golden-Vektoren, `detect/wrinkles.rs` (`MaskTarget::Wrinkles` mit 5 einzeln schaltbaren Zonen: Stirn, Zornesfalte, Krähenfüße, Nasolabial, Marionette), Zonen-UI mit Bühnen-Hover | Natürliche Faltenmilderung mit individueller Zonen-Kontrolle und vollem Poren-Erhalt | `pnpm check` + Parität `≤ 1/255` |
| **M5** | **Gesichtskonturen (`faceContour`)** | `edit/contour.rs` (kompakt-gestützte diffeomorphe $C^2$-Kerne aus 16-Punkt-Anker-Rig + semantischen Reglern für Gesicht, Augen, Nase, Mund; `Fast`-Bilinear & `High`-Catmull-Rom; BBox-Optimierung), WebGL2-Warp-Shader + Overlay-Mitverformung + Canvas2D + Golden-Vektoren, `MaskTarget::FaceContour`, Gesichtskonturen-Panel inkl. Gruppenfoto-Auswahl | Hintergründe bleiben 100 % unverzerrt; 60-fps-Live-Sculpting ohne Masken-Drift (`E41`) | `pnpm check` + Parität `≤ 1/255` |
| **M6** | **Schnelle Porträtoptimierung & Profi-Beauty** | `detect/beauty.rs` (`MaskTarget::{Lips, DodgeBurn, QuickPortrait, BeautySuite}` im Single-Pass), dediziertes „Porträt“-Panel (`Shift+p`) mit Modus **Schnell** (1-Klick, Master-Intensität, Schnell-Toggles, Personen-Filter, 100-%-Gesichtszoom) & Modus **Profi** (6-Stufen-Beauty inkl. 3D Dodge & Burn, Stil-Vorlagen *Natürlich / Studio / Editorial*, 1-Klick Retusche-Variante), Smart Portrait Profiles & Batch-Anwendung, MCP- & Doku-Abschluss (`architecture.md`, `mcp*.md`), Docker-Smoke-Test | Komplette Portrait- & Beauty-Suite von 1-Klick-Schnelloptimierung bis Studio-Beauty-Workflow in Desktop, NAS-Server & MCP | `pnpm check` + `docker/smoke-test.sh` grün |

---

## 2. Verbindliche Regeln für alle Meilensteine

1. **Ein Kern, drei Hüllen (`A2`, `A59`):** Bildmathematik und Detektion gehören ausschließlich in `pc_lib`; `commands.rs`, `server/src/api.rs` und `mcp/src/tools.rs` delegieren nur.
2. **Originale unveränderlich (`A46`):** `write_guard.rs` bleibt unverändert streng; `detect_portrait_masks` ist strikt Read-Only (`A69`).
3. **`v2.0.0`-Vorwärtskompatibilität (`A50`, `A63`, `A77`):** `sidecar-v1.schema.json` bleibt `version: 1`; `masked.params.role` bleibt im `v2.0.0`-Enum, neue Rollen stehen in `retouchRole`; neue Ops degradieren sauber über `TypedOp::Unknown`.
4. **DTO-Synchronität:** Änderungen an `src-tauri/src/model.rs` / `error.rs` immer zeitgleich in `src/app/core/**.models.ts` / `fs-error*.ts` samt Unit-Test.
5. **Pixelparität (`A54`):** Jede neue Bildoperation hat Golden-Vektoren in `tests/edit-vectors.json` mit `≤ 1/255` Abweichung über Rust, WebGL2 (`glslFloat()`) und Canvas2D.
6. **0 neue ML-Modelle, C++-freier Build (`A41`, `A70`):** Alle Detektoren nutzen das gebündelte YuNet + FaceMesh in reinem Rust; keine C/C++-Abhängigkeiten.
7. **Frontend-Standards (`A33`, `A34`):** Angular 22 (zoneless, Signals, `OnPush`, Standalone, `inject()`), Tokens für `dark`/`light` (WCAG AA), DE/EN-Texte, Aktionskatalog & Keymaps konfliktfrei.
8. **Qualitäts-Gate:** Nach jedem Meilenstein `pnpm check` vollständig grün; kein `git push` ohne Freigabe.

---

## 3. Modul-Übersicht (Neu & Erweitert)

| Bereich | Neue Module | Erweiterte Bestandsmodule |
|---|---|---|
| **Schemas & Doku** | `prompts/010-portrait-retouch.{design,plan}.md` | `docs/schemas/sidecar-v1.schema.json`, `docs/architecture.md`, `docs/mcp*.md`, `tests/edit-vectors.json` |
| **Rust: Edit-Engine** | `src-tauri/src/image/edit/{heal,smooth,wrinkle,contour}.rs` | `src-tauri/src/image/edit/{mod,ops,mask,geometry}.rs` |
| **Rust: Detektion & Core** | `src-tauri/src/image/detect/{eyes,blemish,skin,wrinkles,beauty}.rs` | `src-tauri/src/image/detect/{mod,faces}.rs`, `src-tauri/src/{model,app,presets}.rs`, `src-tauri/mcp/src/{tools,tests}.rs` |
| **Angular: Core & Testing** | – | `src/app/core/sidecar/sidecar.models.ts`, `src/app/core/actions/{action-catalog*,keymap.base.json}`, `src/testing/fake-sidecar-api.ts` |
| **Angular: Editor & Bühne** | `src/app/features/editor/portrait-panel.*`, `src/app/features/editor/spot-overlay.*`, `src/app/features/editor/contour-panel.*` | `src/app/features/editor/{edit-math,gl-pipeline,canvas-pipeline,action-chain.logic,action-chain,editor.store,editor-panel,mask-panel,mask-overlay,editor-texts*}.*`, `src/app/features/viewer/viewer.*`, `src/app/features/shell/esc-step.ts`, `src/styles.css` |

---

## 4. Fortschritt

- [x] M1: Gemeinsames FaceMesh-Fundament & Augen aufhellen (`eyes` + `iris`)
- [x] M2: Einzelne Pickel entfernen (`spotHeal`, Auto-Quelle, Pickel-Scan & Bühnen-Overlay)
- [x] M3: Haut glätten & Augenringe reduzieren (`skinSmooth` Frequenztrennung + `underEyes`)
- [ ] M4: Falten reduzieren (`wrinkleReduce` & 5 schaltbare Gesichtszonen)
- [ ] M5: Gesichtskonturen verändern (`faceContour` diffeomorphe Landmark-Verformung)
- [ ] M6: Schnelle Porträtoptimierung & Professionelle Beauty-Retusche (3D Dodge & Burn, Batch & MCP)
