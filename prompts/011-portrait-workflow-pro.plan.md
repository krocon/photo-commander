# Umsetzungsplan 011: Portrait-Workflow Pro

> **Design-Spec:** [`011-portrait-workflow-pro.design.md`](011-portrait-workflow-pro.design.md) (`A79–A88`, `E47–E56`).
> **Bestehende Basis:** Photo Commander `v2.0.0+` (inkl. `009-masks-and-portrait` und `010-portrait-retouch`).
> Jeder Meilenstein hat seinen eigenen ausführlichen Prompt (`012`–`015`), liefert ein eigenständig nutzbares, getestetes Inkrement und schließt mit vollständig grünem `pnpm check` + eigenem Conventional Commit (ohne `git push`) ab.

---

## 1. Meilensteine & Abhängigkeiten

```mermaid
flowchart LR
  M1["M1 (012): Culling, Augen-Schärfe & Vergleichsansicht"] --> M3["M3 (014): Auto-Headshot, Serien-Abgleich & Color Grading"]
  M2["M2 (013): lineHeal, skinTone, Brillen/Catchlight & Auto-Mask"] --> M3
  M3 --> M4["M4 (015): Motiv-Bokeh, Export-Profile & Unraid-Proofing"]
```

| # | Prompt | Titel | Kern-Lieferumfang | Gate |
|---|---|---|---|---|
| **M1** | [`012-culling-and-compare.prompt.md`](012-culling-and-compare.prompt.md) | **Culling, Augen-Schärfe & Vergleichsansicht** | `detect/quality.rs` (EAR Blinzel-Erkennung + Laplacian-Augenschärfe auf FaceMesh, Read-Only + Cache), Ordner-Qualitäts-Scan & Raster-Badges/Filter, 1-Klick-Augen-Zoom (`Shift+z`), Gesichts-Folgen beim Blättern (`Shift+f`), Vergleichsansicht für 2–4 Fotos (`c`/`n`) mit synchronem 100-%-Gesichtszoom & Direkt-Wertung (`1–5`, `X`), MCP-Erweiterung | `pnpm check` grün |
| **M2** | [`013-precision-retouch-and-automask.prompt.md`](013-precision-retouch-and-automask.prompt.md) | **Präzisions-Retusche & Auto-Mask** | `op: "lineHeal"` (Haar-/Linien-Heilung, Rust + WebGL2 + Canvas2D + Golden-Vektoren + Bühnen-Overlay, Taste `u`), `op: "skinTone"` (Hautton-Angleichung & Rötungen, Rust + WebGL2 + Canvas2D + Golden-Vektoren), Brillen-Reflex-Dämpfung & Augen-Catchlight (`detect/eyes.rs`), Kanten-bewusster Auto-Mask-Pinsel (`MaskShape::Brush.autoMask`) | `pnpm check` + Parität `≤ 1/255` |
| **M3** | [`014-series-headshots-and-grading.prompt.md`](014-series-headshots-and-grading.prompt.md) | **Serien-Workflow, Auto-Headshots & Color Grading** | `detect/framing.rs` + `apply_headshot_framing` (Augen-Begradigung & LinkedIn/Social/Print/Passbild-Ausschnitte einzeln & im Batch, `Shift+a`), `detect/series_match.rs` + `match_series_look` (Belichtung & Hautton an Referenz-Porträt angleichen), `op: "colorGrading"` (3-Wege Schatten/Mitten/Lichter-Farbräder, Rust + WebGL2 + Canvas2D + Golden-Vektoren, `Shift+k`), MCP- & Server-Integration | `pnpm check` + Parität `≤ 1/255` |
| **M4** | [`015-subject-bokeh-export-and-proofing.prompt.md`](015-subject-bokeh-export-and-proofing.prompt.md) | **Motiv-Freistellung, Porträt-Bokeh, Export-Profile & Unraid-Proofing** | Lokales Segmentierungs-ONNX-Modell (`detect/subject.rs`, permissiv, `pnpm notices`), `op: "portraitBokeh"` (Vordergrund-bewusster Hintergrund-Blur + Subject-Pop, Rust + WebGL2 + Canvas2D + Golden-Vektoren), Export-Profile (`<config>/export-profiles/`) & reines Rust-Wasserzeichen (`image/watermark.rs`), gehärteter Unraid-Kunden-Proofing-Modus (`PC_PROOFING`, `server/src/proofing.rs`), Doku-Abschluss (`architecture.md` `A79–A88`, `server*.md`, `unraid*.md`, `mcp*.md`, `sidecar-v1.schema.json`) & Docker-Smoke-Test | `pnpm check` + Parität `≤ 1/255` + `docker/smoke-test.sh` grün |

---

## 2. Verbindliche Regeln für alle Meilensteine

1. **Ein Kern, drei Hüllen (`A2`, `A59`):** Analyse, Bildmathematik, Wasserzeichen und Proofing-Speicher liegen ausschließlich in `pc_lib`; `commands.rs`, `server/src/api.rs` und `mcp/src/tools.rs` delegieren nur.
2. **Originale unveränderlich (`A46`):** `write_guard.rs` bleibt unverändert streng; alle neuen Analyse-Commands sind strikt Read-Only (`A69`); Export-Profile und Proofing-Daten liegen ausschließlich unter `<config>` (`A38`).
3. **`v1.2.0`/`v2.0.0`-Vorwärtskompatibilität (`A50`, `A63`, `A77`):** `sidecar-v1.schema.json` bleibt `version: 1`; `masked.params.role` bleibt im `v2.0.0`-Enum.
4. **DTO-Synchronität:** Jede Änderung an `src-tauri/src/model.rs` / `error.rs` zeitgleich in `src/app/core/**.models.ts` / `fs-error*.ts` samt Unit-Test und Fakes in `src/testing/`.
5. **Pixelparität (`A54`):** Jede neue Bildoperation hat Golden-Vektoren in `tests/edit-vectors.json` mit `≤ 1/255` Abweichung über Rust, WebGL2 (`glslFloat()`) und Canvas2D.
6. **Reines Rust ohne C/C++ (`A41`):** Keine C/C++-Abhängigkeiten, keine externen Programme; `pnpm rust:server` (`--no-default-features`) und `pnpm notices:check` müssen immer grün sein.
7. **Frontend-Standards (`A33`, `A34`):** Angular 22 (zoneless, Signals, `OnPush`, Standalone, `inject()`), Tokens in `dark` + `light` (WCAG AA), DE+EN Texte, konfliktfreie Keymaps, saubere `Esc`-Kette.
8. **Git-Disziplin:** Nach jedem Meilenstein Fortschritt unten abhaken, `pnpm check` vollständig grün ausführen und einen eigenen Conventional Commit anlegen. **Niemals `git push`!**

---

## 3. Fortschritt

- [x] M1 (`012`): Culling, Augen-Schärfe, Blinzel-Erkennung & Vergleichsansicht (2–4 Fotos)
- [ ] M2 (`013`): Präzisions-Retusche (`lineHeal`, `skinTone`, Brillen-Glanz & Catchlights, Auto-Mask-Pinsel)
- [ ] M3 (`014`): Serien-Workflow (Auto-Headshot-Framing, Serien-Angleichung & 3-Wege Color Grading)
- [ ] M4 (`015`): Motiv-Freistellung (`portraitBokeh`), Export-Profile + Wasserzeichen, Unraid-Proofing & Doku/Docker
