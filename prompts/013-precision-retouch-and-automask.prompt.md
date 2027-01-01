# Prompt 013 (M2): Präzisions-Retusche (`lineHeal`, `skinTone`, Brillen-Glanz, Catchlights & Auto-Mask)

> **Meilenstein 2** aus [`011-portrait-workflow-pro.plan.md`](011-portrait-workflow-pro.plan.md).
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `prompts/011-portrait-workflow-pro.design.md` (`A80–A82`, `E50–E52`, `E56`, §3.1–3.4, §4.2–4.3)
> - Bestandscode: `src-tauri/src/image/edit/{mod,ops,heal,mask,color,neutralize}.rs`, `src-tauri/src/image/detect/{eyes,skin,beauty}.rs`, `src/app/features/editor/{edit-math,gl-pipeline,canvas-pipeline,action-chain.logic,editor.store,spot-overlay,mask-overlay,mask-panel,portrait-panel,editor-texts*}.*`, `tests/edit-vectors.json`, `docs/schemas/sidecar-v1.schema.json`.

---

## 1. Ziel

Schließe die wichtigsten Detail-Lücken in der Porträt-Retusche mit exakter Pixelparität (`≤ 1/255` Rust ↔ WebGL2 ↔ Canvas2D) und 100 % `v1.2.0`/`v2.0.0`-Vorwärtskompatibilität:

1. **`op: "lineHeal"` (`A80`, `E50`):** Haar-/Linien-Heil-Werkzeug (Taste `u`) für abstehende Haare und Fussel entlang einer gezogenen Polylinie mit parallelem 2D-Oklab-Ebenenabgleich.
2. **`op: "skinTone"` (`A81`, `E51`):** Hautton-Angleichung (Gesicht/Hals/Hände) & gezielte Rötungs-Reduktion in Oklab-Polarkoordinaten mit Lippen-Schutz.
3. **Brillen-Reflexions-Dämpfung & Augen-Catchlights (`E51`):** Neue Detektor-Ziele (`glasses`, `catchlight`) auf Basis der bestehenden FaceMesh-Landmarks (`extract_faces()`).
4. **Auto-Mask-Pinsel (`A82`, `E52`):** Kanten-bewusster Pinsel (`MaskShape::Brush.autoMask`), der Brauen, Wimpern und Haare beim Nachpinseln automatisch schützt.

---

## 2. Anforderungen im Detail

### 2.1 Schema, Ops & Validierung (`ops.rs`, `sidecar-v1.schema.json`, `sidecar.models.ts`)

1. **`TypedOp::LineHeal(LineHealParams)`** (Top-Level, verboten in `masked.ops`):
   - `strokes: Vec<LineHealStroke>` (max. `64`).
   - Pro Stroke: `id`, `enabled`, `mode: Heal | Clone`, `points: Vec<[f32; 2]>` (`2..=64` Punkte in `[-0.25, 1.25]`), `offset: [f32; 2]` (`[-0.5, 0.5]`), `width: f32` (`0.001..=0.06`), `feather: f32` (`0.0..=1.0`, Default `0.4`), `opacity: f32` (`0.0..=100.0`, Default `100.0`).
   - Alle Felder strikt auf `is_finite()` und Grenzen prüfen → sonst `FsErrorCode::InvalidSidecar`.
2. **`TypedOp::SkinTone(SkinToneParams)`** (erlaubt in `masked.ops` & Top-Level):
   - `uniformity: 0..=100` (Default `0`), `redness_reduce: 0..=100` (Default `0`), `target_hue_rad: -3.1416..=3.1416` (Default `0.78`), `target_chroma: 0..=0.25` (Default `0.085`), `hue_shift: -30..=30` (Default `0`), `protect_lips: bool` (Default `true`).
3. **`MaskShape::Brush` Erweiterung (`autoMask`):**
   - Optionales Feld `auto_mask: Option<BrushAutoMask>` (`strength: 0..=100`, `ref_lab: [f32; 3]`, `tolerance: 0.04..=0.35`).
   - Wenn `None` oder `strength == 0`: identisches Verhalten wie bisher (0 Performance-Einbuße, alle alten Vektoren unverändert!).
4. **`MaskRetouchRole` & `MaskTarget`:**
   - `retouchRole` um `"glasses"` und `"catchlight"` erweitern (`role` bleibt strikt im `v2.0.0`-Enum, `A77`).
   - `MaskTarget` um `Glasses`, `Catchlight` (und `SkinTone` für auto-kalibrierte Hautton-Maske) in `model.rs`, `sidecar.models.ts` und `mcp/src/tools.rs` erweitern.
5. **`docs/schemas/sidecar-v1.schema.json`:** Alle neuen `$defs` (`lineHealParams`, `lineHealStroke`, `skinToneParams`, `brushAutoMask`, erweiterte `maskRetouchRole`) unter `version: 1` eintragen.

### 2.2 Deterministische Bild-Engine (Rust + WebGL2 + Canvas2D + Golden Vectors, `A54`)

1. **`src-tauri/src/image/edit/line_heal.rs`** (und `edit-math.ts` + `gl-pipeline.ts` + `canvas-pipeline.ts`):
   - Wiederverwendet die geschlossene 3×3-Oklab-Ebenen-Lösung aus `heal.rs` (`A72`), angepasst auf 16 deterministische Flanken-Samples beidseits entlang der Polylinie im Abstand `1.25 * width` (Ziel vs. Quelle + `offset`).
   - Bearbeitet in Rust ausschließlich die erweiterte Bounding-Box jedes aktiven Strichs (schnell auch auf 61 MP).
   - WebGL2: eigener kompakte `LINE_HEAL_FRAG_SRC`-Pass (alle Float-Literale über `glslFloat()`, übergibt Strich-Segmente und gefittete Ebenen-Koeffizienten als Uniforms, verarbeitet Chunks bis 16 Segmente je Draw-Call).
   - **Auto-Offset-Helfer (`detect/blemish.rs` oder `edit/line_heal.rs`):** Wählt für eine gezeichnete Polylinie automatisch die glattere der beiden Normalen-Seiten (Abstand `2.2 * width`, vergleicht lokale Varianz) als Start-`offset`!
2. **`src-tauri/src/image/edit/skin_tone.rs`** (und Punkt-Op in `edit-math.ts` + `gl-pipeline.ts` + `canvas-pipeline.ts`):
   - Exakt nach Design `011` §4.3 (Oklab-Winkel-Konvergenz Richtung `targetHueRad + hueShift`, isolierte Rötungs-Reduktion über `a_ref`, weicher Lippen-Schutz).
   - Punktweise ausführbar → 0 zusätzliche FBO-Slots, funktioniert nahtlos innerhalb jeder `masked`-Op!
3. **`MaskShape::Brush.autoMask` in `mask.rs`, `edit-math.ts` und `gl-pipeline.ts`:**
   - Bei `autoMask.strength > 0`: multipliziert die geometrische Pinsel-Alpha am Pixel `(x, y)` mit
     `mix(1.0, exp(-distLabSq / (2.0 * tol * tol)), strength / 100.0)`
     gegen das unbearbeitete Quellpixel vor der `masked`-Op (identisch in Rust, WebGL2-Masken-Shader über Input-Sampler und Canvas2D).
4. **Golden-Vektoren in `tests/edit-vectors.json`:**
   - Mindestens **6 neue Vektoren**:
     1. `line_heal_hair_heal` (Oklab-Ebenenabgleich entlang schräger Linie auf Helligkeitsverlauf)
     2. `line_heal_clone_mode` (reiner Klon-Streifen)
     3. `skin_tone_uniform_and_redness` (rötliche Haut wird auf Referenzton angeglichen, Lippenrot geschützt)
     4. `skin_tone_masked_roi` (`skinTone` innerhalb einer `masked`-Op)
     5. `brush_automask_edge_protect` (Pinsel über Haut/Haar-Kante schützt den dunklen Haar-Bereich)
     6. `retouch_chain_with_line_heal_and_skin_tone` (kombinierte Kette inkl. Mid-Chain-Delete-Test)
   - Rust (`image/edit/mod.rs` Tests) und Frontend (`edit-math.spec.ts` / `gl-pipeline.spec.ts`) müssen alle neuen + bestehenden Vektoren mit **≤ 1/255** Abweichung bestehen!

### 2.3 Detektoren für Brillen-Glanz, Catchlights & Hautton-Referenz (`detect/eyes.rs`, `detect/skin.rs`)

1. **`MaskTarget::Glasses` (`detect/eyes.rs`):**
   - Leitet aus den FaceMesh-Augen-/Nasenrücken-/Schläfen-Landmarks zwei abgerundete Brillenglas-Polygone ab + ein Oklab-Highlight-Gatter (`L >= 0.72`, hoher Reflex-Farbstich) mit konservativem `highlights: -45`, `neutralize` (Grün-/Magenta-Entspiegelungs-Reflex dämpfen) und `clarity`-Schutz — nachpinselbar wie jede Maske (`retouchRole: "glasses"`).
2. **`MaskTarget::Catchlight` (`detect/eyes.rs`):**
   - Platziert zwei winzige, weiche Radial-Shapes im oberen Quadranten (10:30 Uhr / 1:30 Uhr) jeder erkannten Iris (Skalierung relativ zum Iris-Radius aus FaceMesh!) mit dezentem `exposure: +0.55`, `whites: +25`, `opacity: 55` (`retouchRole: "catchlight"`), jederzeit in Position und Deckkraft anpassbar.
3. **`MaskTarget::SkinTone` (`detect/skin.rs`):**
   - Verwendet die kalibrierte Wangen-Referenz `(L_skin, a_skin, b_skin)` aus `extract_faces()` als `targetHueRad = atan2(b_skin, a_skin)` und `targetChroma = hypot(a_skin, b_skin)` und liefert eine vorgefüllte `masked`-Op (`retouchRole: "skin"`) mit `skinTone` (`uniformity: 35`, `rednessReduce: 30`).

### 2.4 Frontend-UI: Bühnen-Overlay für `lineHeal`, Auto-Mask-Schalter & Porträt-Controls

1. **Interaktives Linien-Heil-Overlay (`src/app/features/editor/line-heal-overlay.{ts,html,css,spec.ts}`):**
   - Taste **`u`** (`editor.lineHeal` im `viewer`-Kontext) startet/beendet den Haar-Heil-Modus; `Esc` beendet ihn als ersten Schritt (`esc-step.ts` um `'lineHeal'` erweitern).
   - Ziehen zeichnet eine geglättete Polylinie (Douglas-Peucker-Reduktion auf ≤ 24 Stützpunkte), wählt automatisch die saubere Nachbar-Seite als `offset`, zeigt Ziel- und Quell-Linie sowie verschiebbaren Quell-Griff; `,` / `.` und `Alt+Scroll` ändern `width`; `Entf`/`Backspace` entfernt den gewählten Strich.
   - Einbindung in `ViewerStage`, `EditorStore`, `action-chain.logic.ts` (kanonische Position direkt nach `spotHeal`, vor `masked` und `faceContour`, `E41`) und `editor-panel.html` (eigene Gruppe oder Tab neben Makel entfernen).
2. **Auto-Mask im Masken-Panel & `mask-overlay.ts` (`E52`):**
   - Toggle **„Auto-Mask“** + Toleranz-Regler im Masken-Panel bei aktivem Pinsel.
   - Beim `pointerdown` des Pinselstrichs liest `ViewerStage` / `MaskOverlay` die lokale Oklab-Farbe am Klickpunkt aus der Live-Quelle (`sampleSourceLabAt(x, y)`) und speichert sie in `shape.autoMask.refLab` — funktioniert vollständig live bei 60 fps!
3. **Brillen-Glanz, Catchlights & Hautton im Porträt-Profi-Panel & Masken-Panel (`E51`):**
   - Neue Schnellstufen im Profi-Porträt-Panel (`portrait-panel.html`) + Regler für `skinTone` (`uniformity`, `rednessReduce`, `hueShift`, `protectLips`) im Masken-Panel, komplett in DE + EN (`editor-texts{,.de}.ts`).

---

## 3. Pflicht-Tests & Abschluss-Gate

1. **Rust:**
   - Unit-Tests in `line_heal.rs`, `skin_tone.rs`, `mask.rs` (`autoMask`), `ops.rs` (Validierung & Forward-Compat), `detect/eyes.rs` (`glasses`, `catchlight`), `detect/skin.rs` (`skinTone`).
   - Alle Golden-Vektoren in `tests/edit-vectors.json` grün (Rust + TS ≤ 1/255).
   - `write_guard.rs` & `pnpm rust:server` (`--no-default-features`) grün.
2. **Frontend:**
   - `line-heal-overlay.spec.ts`, `edit-math.spec.ts`, `mask-overlay.spec.ts` (Auto-Mask-Sampling), `portrait-panel.spec.ts`, `esc-step.spec.ts`, `keymap.spec.ts`, `catalogs.spec.ts`, `theme.spec.ts`.
3. **Abschluss-Gate:**
   - M2 in `prompts/011-portrait-workflow-pro.plan.md` abhaken (`- [x] M2`).
   - `pnpm format && cargo fmt --manifest-path src-tauri/Cargo.toml -p photo-commander -p photo-commander-server -p photo-commander-mcp && pnpm check` vollständig grün.
   - Sauberer Conventional Commit: `feat(portrait): implement M2 lineHeal, skinTone, glasses/catchlight & auto-mask` (**kein `git push`!**).
