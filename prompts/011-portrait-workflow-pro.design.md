# Design 011: Portrait-Workflow Pro – Culling, Präzisions-Retusche, Serien-Tools & Kunden-Proofing

> **Status:** Bereit zur Umsetzung · **Basis:** Photo Commander `v2.0.0+` (`main`, inkl. `009-masks-and-portrait` und `010-portrait-retouch`)
> **Vorläufer:** [`001-mvp.design.md`](001-mvp.design.md) (`E1–E20`), [`002-lightroom-evolution.design.md`](002-lightroom-evolution.design.md) (`A46–A62`, `E21–E34`), [`009-masks-and-portrait.design.md`](009-masks-and-portrait.design.md) (`A63–A70`, `E35–E40`), [`010-portrait-retouch.design.md`](010-portrait-retouch.design.md) (`A71–A78`, `E41–E46`) und [`docs/architecture.md`](../docs/architecture.md) (`A1–A78`).
> **Umsetzungsplan & Meilenstein-Prompts:** [`011-portrait-workflow-pro.plan.md`](011-portrait-workflow-pro.plan.md), [`012-culling-and-compare.prompt.md`](012-culling-and-compare.prompt.md), [`013-precision-retouch-and-automask.prompt.md`](013-precision-retouch-and-automask.prompt.md), [`014-series-headshots-and-grading.prompt.md`](014-series-headshots-and-grading.prompt.md), [`015-subject-bokeh-export-and-proofing.prompt.md`](015-subject-bokeh-export-and-proofing.prompt.md).

---

## 1. Ziel, Umfang & Leitprinzipien

Design `011` schließt die verbleibenden Praxis-Lücken für Porträt-, Hochzeits- und Business-Headshot-Fotografen in **4 eigenständig nutzbaren Meilensteinen** — von der schnellen Serien-Auswahl über Feinst-Retusche und konsistente Serienentwicklung bis zur Übergabe an Kunden direkt über das eigene NAS (Unraid):

1. **Bereich 1 (M1 / `012`) – Culling, Augen-Schärfe & Vergleichsansicht:**
   - Lokale **Augen-Schärfe-Bewertung** & **Blinzel-Erkennung** (*Eye Aspect Ratio*) pro Gesicht direkt aus dem bestehenden 468-Punkt-FaceMesh (0 neue ML-Modelle).
   - **1-Klick-Augen-Zoom** (Zyklus über das schärfste / alle erkannten Augen) & **Gesichts-Verfolgung beim Blättern** im 100-%-Zoom.
   - **Vergleichsansicht (2–4 Fotos nebeneinander)** mit synchronem 100-%-Gesichtszoom und direkter Bewertung (`1–5`, `X`).
2. **Bereich 2 (M2 / `013`) – Präzisions-Retusche & Auto-Mask:**
   - **`op: "lineHeal"`**: Linien-/Streifen-Heilung für abstehende Haare, Faltenfäden und Fussel (Oklab-2D-Ebenenabgleich entlang einer Polylinie).
   - **`op: "skinTone"`**: Hautton-Angleichung (Oklab-Farbwinkel Richtung Referenz-Wange) & gezielte Rötungs-Reduktion (Gesicht/Hals/Hände).
   - **Brillen-Reflexions-Dämpfung & Augen-Catchlights**: Lokale Reflex-Beruhigung und subtiler, dosierbarer Fanglicht-Reflex in der Iris (`masked` + `detect/eyes.rs`).
   - **Auto-Mask (Kanten-erkennender Pinsel)**: Optionale Oklab-Farbdistanz-Gewichtung direkt am Pinsel-Shape schützt Brauen, Wimpern und Haaransatz beim Nachpinseln.
3. **Bereich 3 (M3 / `014`) – Serien-Workflow, Headshots & Color Grading:**
   - **Auto-Headshot-Framing & Augen-Begradigung**: Automatischer Roll-Ausgleich über die Augenlinie + standardisierte Ausschnitts-Vorlagen (*LinkedIn 1:1*, *Instagram 4:5*, *Print 2:3*, *Passbild*) einzeln und im Smart-Batch über ganze Serien.
   - **Serien-Angleichung („Match Exposure & Skin“)**: Kalibriert Belichtung, Weißabgleich und Wangen-Luminanz einer Auswahl automatisch auf ein gewähltes Referenz-Porträt.
   - **`op: "colorGrading"`**: 3-Wege-Farbräder für **Schatten / Mitten / Lichter** + Balance & Blending für konsistente filmische Porträt-Looks.
4. **Bereich 4 (M4 / `015`) – Motiv-Freistellung, Porträt-Bokeh, Export-Profile & Unraid-Proofing:**
   - **Lokale Motiv-/Hintergrund-Trennung** mit genau **einem** kompakten, permissiv lizenzierten ONNX-Modell (~2–5 MB, Apache-2.0/MIT in `tract-onnx`, 0 C/C++) für Hintergrund-Abdunkeln („Subject Pop“) und **`op: "portraitBokeh"`** (subtile, kantenbewusste Objektiv-Unschärfe auf dem Hintergrund).
   - **Export-Profile & reines Rust-Wasserzeichen**: Gespeicherte Export-Rezepte (*Web/Social 2048 px + Ausgabeschärfe*, *Print 16-Bit TIFF*, *Kunden-Vorschau + Text-Signatur*) ohne externe Programme (`A41`).
   - **Kunden-Auswahlmodus auf Unraid (`PC_PROOFING`)**: Gehärtete, eigenständige Auswahl-Oberfläche auf dem HTTP-Server — Kunden blättern mit eigenem Zugang, vergeben Favoriten/Kommentare **ausschließlich** unter `/config/proofing/`, ohne jemals `/photos` zu beschreiben oder Originale/Editor zu sehen.

### Verbindliche Invarianten (gelten für M1–M4 ausnahmslos)

1. **Absoluter Original-Schutz (`A46`):** `write_guard.rs` bleibt unverändert streng; Original-Fotodateien werden niemals verändert, umbenannt oder gelöscht. Proofing-Auswahlen und Export-Profile liegen ausschließlich unter `<config>` (`A38`).
2. **100 % Vorwärts- & Abwärtskompatibilität (`A50`, `A63`, `A77`):** `sidecar-v1.schema.json` bleibt `version: 1`. Alle neuen Bildoperationen (`lineHeal`, `skinTone`, `colorGrading`, `portraitBokeh`) sind eigene `op`-Typen und degradieren in `v1.2.0` / `v2.0.0` sauber über `TypedOp::Unknown`. Neue optionale Felder an `MaskShape::Brush` (`autoMask`) bleiben beim Roundtrip erhalten und werden von älteren Versionen ignoriert.
3. **Pixelparität `≤ 1/255` (`A54`):** Jede neue Bildoperation und Auto-Mask-Erweiterung wird identisch in Rust `f32`, WebGL2 (`glslFloat()`) und Canvas2D (`edit-math.ts`) umgesetzt und über neue Golden-Vektoren in `tests/edit-vectors.json` geprüft.
4. **Ein Kern, drei Hüllen (`A2`, `A59`), reines Rust ohne C/C++ (`A41`):** Alle Analysen, Bildmathematik, Wasserzeichen und Proofing-Logik leben in `pc_lib`; `pnpm rust:server` (`--no-default-features`) und das C++-freie `Dockerfile` bleiben jederzeit grün. Neue Crates/Modelle immer mit `pnpm notices` (`THIRD-PARTY-NOTICES.txt`) abgleichen.
5. **Fail Closed & Read-Only-Standard (`A47`, `A60`, `A69`):** Alle Analyse- & Detektions-Endpoints sind strikt Read-Only. Schreibende Batch-Endpoints verlangen `writable` (`403 read_only`). Proofing-Mode (`PC_PROOFING`) ist standardmäßig **aus** (`false`).
6. **Frontend-Standards (`A33`, `A34`):** Angular 22 (zoneless, Signals, `OnPush`, Standalone, `inject()`), Tokens in `dark` & `light` (WCAG AA), DE+EN Texte, konfliktfreie Keymaps (`keymap.spec.ts`), saubere `Esc`-Kette (`esc-step.ts`), Fakes in `src/testing/`.

---

## 2. Architektur- und Design-Entscheidungen (`A79–A88`, `E47–E56`)

### Architektur (`A79–A88`, Erweiterung von `docs/architecture.md`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A79 | **Lokale Portrait-Qualitätsanalyse (`image/detect/quality.rs`) auf dem 468-Punkt-FaceMesh** | Berechnet pro erkanntem Gesicht deterministisch **Eye Aspect Ratio (EAR)** je Auge (Blinzel-Status: `open \| squinting \| closed`), **Laplacian-Iris-Schärfe** (normiert `0..100` auf der 1600-px-Vorschau) sowie den normierten Augen-Mittelpunkt (`bestEye`). Strikt Read-Only (`A69`), Ergebnis wird im RAM-/Disk-Analyse-Cache je `(photo_id, mtime, size)` gehalten — 0 Schreibzugriffe im Foto-Ordner, 0 neue ML-Modelle. |
| A80 | **Streifen-Patch-Healing (`op: "lineHeal"`) entlang einer Polylinie mit 2D-Oklab-Ebenenabgleich** | Erweiterung des Ebenenabgleichs aus `A72` auf schmale Polylinien (`points: [[x,y], ...]`, `width`, `offset: [dx, dy]`): sampelt parallele Referenzstreifen beidseits in Distanz `1.25 * width` und überträgt reale Haut-/Stofftextur mit nahtloser Beleuchtungsanpassung für abstehende Haare und Fussel bei `≤ 1/255`-Parität. |
| A81 | **Hautton-Angleichung & Rötungs-Kontrolle (`op: "skinTone"`) in Oklab-Polarkoordinaten** | Arbeitet in `masked.ops` (und Top-Level): dreht den Oklab-Farbwinkel $\theta = \operatorname{atan2}(b, a)$ innerhalb eines sanften Haut-Sektors gezielt Richtung kalibriertem Referenz-Winkel `targetHueRad` (`uniformity`), reduziert isoliert übermäßiges $+a$ (`rednessReduce`) und schützt Lippen/Lichter — für konsistente Haut zwischen Gesicht, Hals und Händen über Fitzpatrick I–VI. |
| A82 | **Kanten-bewusster Auto-Mask-Pinsel (`autoMask` an `MaskShape::Brush`)** | Optionales Feld `autoMask?: { strength: 0..100, refLab: [L, a, b], tolerance: 0.04..0.35 }`. Multipliziert die analytische Pinsel-SDF pixelgenau mit einem weichen Oklab-Distanz-Gatter $\exp(-d_{\text{Lab}}^2 / (2\sigma^2))$ gegen die beim Pinsel-Startpunkt aufgenommene Farbe — schützt Brauen, Wimpern und Haare ohne Bitmap-Masken. |
| A83 | **Deterministisches Auto-Headshot-Framing (`detect/framing.rs` + `apply_headshot_framing`)** | Nutzt Augen-Rollwinkel (`rollRad`), Gesichtsbreite (`faceWidth`) und Augenmitte aus `extract_faces()` (`A71`), berechnet exakt den resultierenden `op: "crop"` (`x, y, width, height, angle, aspect`) nach festen Regeln (*LinkedIn 1:1*, *Portrait 4:5*, *Print 2:3*, *Passbild*, konfigurierbare Augenhöhe & Kopfraum) und kann einzeln oder im Batch (`apply_headshot_framing`) angewendet werden. |
| A84 | **Serien-Angleichung über Wangen-Referenz (`detect/series_match.rs` + `match_series_look`)** | Misst im Referenzfoto Ziel-Luminanz $L_{\text{ref}}$ und Farbtemperatur-Proxy $(a_{\text{ref}}, b_{\text{ref}})$ nach dessen aktiven Ops auf der Wangen-Region und löst für jedes Zielbild deterministisch geschlossene Deltas für `exposure` (geclampt `±2.0 EV`) und `whiteBalance` (`temperature`/`tint` geclampt `±45`) — wiederholbar und 100 % nicht-destruktiv. |
| A85 | **3-Wege Color Grading (`op: "colorGrading"`) in linearem RGB / Oklab** | Getrennte Farbton- & Sättigungs-Vektoren für **Schatten**, **Mitten** und **Lichter** (`shadows`, `midtones`, `highlights`: `{ hue: 0..360, sat: 0..100, lum: -100..100 }`, `balance: -100..100`, `blending: 0..100`) mit glatten $C^1$-Luminanzgewichten. Vollständig geschlossen und identisch in Rust, WebGL2 und Canvas2D (`A54`). |
| A86 | **Lokale Motiv-/Hintergrund-Trennung (`detect/subject.rs`) & `op: "portraitBokeh"`** | Genau ein kompaktes, permissiv lizenziertes ONNX-Segmentierungsmodell (Apache-2.0/MIT, ~2–5 MB in `tract-onnx` hinter Cargo-Feature `face-detect`, offline gebündelt) erzeugt eine kompakte **Kontur-Maske** (Polygon/Gitter-Matte als kompakte `mask`-Repräsentation, ≤ 4 KB JSON, `A64`/`A65`). `op: "portraitBokeh"` kombiniert separablen Hintergrund-Blur mit Kanten-Schutz (4-Slot-WebGL2-FBO-Pool) und optionalem Hintergrund-Abdunkeln/Entsättigen. Ohne `face-detect` weiterhin sauberer `501 detection_unavailable`-Fallback. |
| A87 | **Export-Profile (`<config>/export-profiles/*.json`) & reines Rust-Wasserzeichen (`image/watermark.rs`)** | Wiederverwendbare Export-Profile liegen ausschließlich in `<config>` (`A38`). Optionales Text-Wasserzeichen rendert deterministisch in reinem Rust (eingebetteter permissiver Bitmap-/Vektor-Font, kein System-Font-Zwang, kein C/C++, `A41`) direkt auf das entwickelte `WorkingImage` erst beim Export — Originale bleiben unberührt. |
| A88 | **Gehärteter Unraid-Kunden-Proofing-Modus (`PC_PROOFING`, `server/src/proofing.rs`)** | Standardmäßig **aus** (`PC_PROOFING=false`). Wenn aktiviert, stellt der HTTP-Server eine stark isolierte Auswahl-Ansicht unter `/proofing` (separates Passwort `PC_PROOFING_PASSWORD`, eigene Session/Header-Prüfung) bereit: strikt nur Vorschauen (max. `1600 px`, optional mit Proofing-Wasserzeichen), **kein** Original-Download, **kein** Editor, **keine** Pfad-Offenlegung. Kunden-Favoriten und kurze Kommentare landen ausschließlich atomar in `<config>/proofing/<galleryId>.json` (prüfbar durch `write_guard.rs`). |

### Design-Entscheidungen (`E47–E56`, Erweiterung von `010-portrait-retouch.design.md`)

| Nr. | Frage | Entscheidung |
|---|---|---|
| E47 | **Culling-Signale im Raster & Viewer** | Optionale kompakte Badges an Porträt-Kacheln (Augen-Status: scharf / blinzelt / Augen zu) nach On-Demand-Ordneranalyse + Filter-Chips („Augen offen“, „Schärfste“) ohne automatische Hintergrund-Last beim normalen Ordner-Öffnen (`A62`). |
| E48 | **Vergleichsansicht (2–4 Fotos, Kürzel `n` / im Raster `c`)** | Wenn 2–4 Fotos ausgewählt sind, öffnet `c` (Raster) bzw. `n` (Viewer/Raster) die nebeneinander liegende Vergleichsansicht mit synchronem 100-%-Zoom auf das jeweils erkannte Gesicht/Auge und direkter Sterne-/Ablehnen-Wertung pro Kachel (`1–5`, `X`) sowie Ausscheiden per Taste. |
| E49 | **1-Klick-Augen-Zoom (`Shift+z`) & Gesichts-Folgen (`Shift+f`)** | `Shift+z` springt im 100-%-Zoom direkt auf das schärfste Auge (weiteres Drücken wechselt bei Gruppenfotos von Auge zu Auge). Bei aktivem `Shift+f` (*Gesicht folgen*) zentriert das Blättern (`←`/`→`) im 100-%-Zoom automatisch auf das Gesicht des nächsten Fotos statt auf die alte Koordinate. |
| E50 | **Linien-Heil-Werkzeug (`u`)** | Taste `u` aktiviert das Haar-/Linien-Heil-Werkzeug direkt auf der Bühne: Ziehen zeichnet eine Haar-Linie, die parallele saubere Quelle wird automatisch auf der glatteren Seite gewählt und ist per Griff verschiebbar; `,` / `.` und `Alt+Scroll` passen die Strichbreite an; `Esc` beendet den Modus vor `crop`. |
| E51 | **Hautton- & Glanz-UX im Porträt-/Masken-Panel** | Im Porträt-Profi-Modus und Masken-Panel erscheinen kompakte Regler für **Hautton angleichen**, **Rötungen reduzieren**, **Brillen-Reflex dämpfen** und **Augen-Catchlight** — alle erzeugen transparente, einzeln bearbeitbare Sidecar-Schritte. |
| E52 | **Auto-Mask-Toggle beim Pinsel** | In der Pinsel-Leiste ein einfacher Schalter **„Auto-Mask“** (mit Toleranz-Regler): beim ersten Klick des Pinselstrichs wird der lokale Oklab-Farbton als Referenz aufgenommen, sodass die Maske automatisch an Haaren/Brauen stoppt. |
| E53 | **Auto-Headshot-Framing (`Shift+a`)** | Eigener kompakter Bereich im Geometrie-/Porträt-Panel mit Vorlagen (*LinkedIn 1:1*, *Social 4:5*, *Print 2:3*, *Passbild*), Augenhöhe-Regler und 1-Klick-Batch-Knopf für alle markierten Fotos. |
| E54 | **Serien-Angleichung („Look abgleichen“)** | Aktion „Als Referenz merken“ + „Belichtung & Hautton an Referenz angleichen“ für die aktuelle Mehrfachauswahl; zeigt Vorschau-Zusammenfassung (angepasste Fotos / übersprungene ohne Gesicht). |
| E55 | **Color-Grading-Räder (`Shift+k`)** | Einklappbare Sektion „Color Grading“ im Bearbeiten-Reiter mit 3 interaktiven, tastaturbedienbaren Farbrädern (*Schatten*, *Mitten*, *Lichter*, Pfeiltasten + Maus-Drag + Doppelklick-Reset), Balance- und Mischungs-Regler. |
| E56 | **Konfliktfreie Tastatur & `Esc`-Kette** | Neue Kürzel (gegen `keymap.base.json` geprüft): `c` im `grid` (Vergleich öffnen), `n` in `global`/`viewer` (Vergleich umschalten), `Shift+z` (`viewer.zoomNextEye`), `Shift+f` (`viewer.toggleFaceFollow`), `u` (`editor.lineHeal`), `Shift+a` (`editor.autoHeadshot`), `Shift+k` (`editor.colorGrading`). `Esc`-Reihenfolge erweitert um `lineHeal` neben `spotHeal` sowie `compare` vor `viewer`. |

---

## 3. Sidecar-Schema-Erweiterungen (`sidecar-v1.schema.json`, weiterhin `version: 1`)

### 3.1 `op: "lineHeal"` (M2, Top-Level, verboten in `masked.ops`)

| Feld | Grenzen & Defaults |
|---|---|
| `strokes` | Array, max. **64** Linien |
| `stroke.id` | nicht-leerer String |
| `stroke.enabled` | `bool` (Default `true`) |
| `stroke.mode` | `"heal" \| "clone"` (Default `"heal"`) |
| `stroke.points` | Array von `[x, y]` in `[-0.25, 1.25]`, **2..=64** Punkte |
| `stroke.offset` | `[dx, dy]` in `[-0.5, 0.5]` (Versatz zur sauberen Parallel-Quelle) |
| `stroke.width` | `0.001..=0.06` (Halbbreite relativ zu `max(W, H)`) |
| `stroke.feather` | `0.0..=1.0` (Default `0.4`) |
| `stroke.opacity` | `0.0..=100.0` (Default `100.0`) |

### 3.2 `op: "skinTone"` (M2, erlaubt in `masked.ops` & Top-Level)

| Feld | Grenzen & Defaults |
|---|---|
| `uniformity` | `0.0..=100.0` (Default `0.0`, Stärke der Oklab-Winkel-Angleichung) |
| `rednessReduce` | `0.0..=100.0` (Default `0.0`, gezielte Reduktion von übermäßigem $+a$) |
| `targetHueRad` | `-3.1416..=3.1416` (Default `0.78`, typ. Hautton-Winkel aus Wangen-Referenz) |
| `targetChroma` | `0.0..=0.25` (Default `0.085`, Referenz-Haut-Chroma) |
| `hueShift` | `-30.0..=30.0` (Default `0.0`, manuelle Fein-Nuance in Grad) |
| `protectLips` | `bool` (Default `true`, dämpft Eingriff bei hoher Rot-Chroma) |

### 3.3 `MaskShape::Brush.autoMask` (M2, optional an `brush`)

```json
"autoMask": {
  "strength": 70,
  "refLab": [0.68, 0.055, 0.072],
  "tolerance": 0.14
}
```
- `strength`: `0..=100` (Default `0` = aus)
- `refLab`: `[L, a, b]` (`L ∈ [0, 1]`, `a, b ∈ [-0.5, 0.5]`)
- `tolerance`: `0.04..=0.35` (Default `0.14`)

### 3.4 `masked.params.retouchRole` Ergänzungen (M2 & M4, `A77`)

Bestehende Werte bleiben erhalten; neu ergänzt: `"glasses"`, `"catchlight"`, `"subject"`, `"background"`. `masked.params.role` bleibt unverändert im `v2.0.0`-Enum (`"teeth" | "eyes" | "sky" | "custom"`).

### 3.5 `op: "colorGrading"` (M3, Top-Level & in `masked.ops`)

| Feld | Grenzen & Defaults |
|---|---|
| `shadows`, `midtones`, `highlights` | Objekt `{ hue: 0..=360, sat: 0..=100, lum: -100..=100 }` (Default `0, 0, 0`) |
| `balance` | `-100.0..=100.0` (Default `0.0`, verschiebt Schatten/Lichter-Grenzpunkt) |
| `blending` | `0.0..=100.0` (Default `50.0`, Überlappungsbreite der Tonwert-Zonen) |

### 3.6 `op: "portraitBokeh"` (M4, Top-Level, verboten in `masked.ops`)

| Feld | Grenzen & Defaults |
|---|---|
| `blur` | `0.0..=100.0` (Default `0.0`, Hintergrund-Unschärfe) |
| `radius` | `0.5..=8.0` (Default `3.0`, normiert auf `ref_long_side = 2000`) |
| `bgExposure` | `-2.0..=1.0` (Default `0.0`, Hintergrund-Abdunkeln/Aufhellen in EV) |
| `bgSaturation` | `-100.0..=100.0` (Default `0.0`, Hintergrund entsättigen) |
| `edgeFeather` | `0.0..=1.0` (Default `0.35`, weicher Übergang an der Motivkante) |
| `matte` | Kompakte Motiv-Maske (`mask: MaskDefinition` oder `grid: { w: 16..=64, h: 16..=64, alpha: string (base64 R8, max 4096 B) }`), strikt validiert |

---

## 4. Mathematische Spezifikation (`A54`, Rust ↔ WebGL2 ↔ Canvas2D)

### 4.1 Eye Aspect Ratio & Schärfe-Score (`A79`, M1)

- **EAR (MediaPipe FaceMesh 468 Indizes):**
  - Linkes Auge: horizontal `p1=33, p4=133`, vertikal `(p2=160, p6=144)` & `(p3=158, p5=153)`.
  - Rechtes Auge: horizontal `p1=362, p4=263`, vertikal `(p2=385, p6=380)` & `(p3=387, p5=373)`.
  - $\text{EAR} = \frac{\|p_2 - p_6\| + \|p_3 - p_5\|}{2 \cdot \|p_1 - p_4\|}$.
  - Klassifikation: `EAR < 0.17` → `closed`, `0.17 ≤ EAR < 0.23` → `squinting`, `EAR ≥ 0.23` → `open`.
- **Iris-Schärfe-Score (`0..100`):**
  - Auf der Augen-BBox (inkl. 15 % Margin) im Luminanz-Kanal $Y$: 3×3-Laplacian $L(x,y) = -4Y_{x,y} + Y_{x-1,y} + Y_{x+1,y} + Y_{x,y-1} + Y_{x,y+1}$, berechnet wird der robuste Energie-Wert $\sigma_{\text{lap}}$ (90.-Perzentil / RMS normiert auf lokale Luminanz-Varianz) und mittels $\operatorname{clamp}(100 \cdot (1 - e^{-k \cdot \sigma_{\text{lap}}}), 0, 100)$ abgebildet.

### 4.2 `lineHeal` (`A80`, M2)

- Für jeden Strich: minimaler Abstand $d(\mathbf{p})$ zur Polylinie (`segment_dist`) in aspektkorrigierter Metrik (`max(W, H)`).
- Aus $d(\mathbf{p}) \le w$ ergibt sich die weiche Strichmaske $m = 1 - \operatorname{smoothstep}(w \cdot (1 - f), w, d)$ (skaliert mit `opacity / 100`).
- **Beleuchtungsebene**: 16 deterministische Stützpunkte entlang beider Parallel-Flanken der Polylinie im Abstand $1{,}25 w$ (Ziel vs. Quelle verschoben um `offset`), identische 3×3-Normalengleichung wie in `heal.rs` (`A72`) für $(L, a, b)$ in Oklab → pixelgenaue Parität in Rust, WebGL2 und Canvas2D.

### 4.3 `skinTone` (`A81`, M2)

- Pixel $(r,g,b)_{\text{lin}} \to (L, a, b)$ in Oklab, $C = \sqrt{a^2 + b^2}$, $\theta = \operatorname{atan2}(b, a)$.
- Haut-Sektor-Gewicht $w_{\text{skin}}$ (weiches Fenster um $\theta \in [0{,}15, 1{,}35]\,\text{rad}$, $C \in [0{,}015, 0{,}22]$, $L \in [0{,}12, 0{,}95]$) × optionaler Lippen-Schutz $w_{\text{lip}} = 1 - \operatorname{smoothstep}(0{,}09, 0{,}16, a)$.
- Zielwinkel $\theta^* = \text{targetHueRad} + \text{hueShift} \cdot \frac{\pi}{180}$; Winkel-Abweichung $\Delta\theta = \operatorname{wrap}_{[-\pi,\pi]}(\theta^* - \theta)$; neuer Winkel $\theta' = \theta + (\text{uniformity}/100) \cdot 0{,}65 \cdot w_{\text{skin}} \cdot w_{\text{lip}} \cdot \Delta\theta$.
- Rötungs-Reduktion: $a_{\text{ref}} = \text{targetChroma} \cdot \cos(\theta^*)$; Überschuss $e_a = \max(0, a' - a_{\text{ref}})$; $a'' = a' - (\text{rednessReduce}/100) \cdot 0{,}60 \cdot w_{\text{skin}} \cdot w_{\text{lip}} \cdot e_a$.
- Rückkonvertierung Oklab → lineares RGB mit weichem Gamut-Clamp.

### 4.4 `colorGrading` (`A85`, M3)

- Luminanz $Y = \operatorname{clamp}(0{,}2126 R + 0{,}7152 G + 0{,}0722 B, 0, 1)$, Balance-Mitte $m = 0{,}5 - 0{,}25 \cdot (\text{balance}/100)$, Übergangsbreite $b_w = 0{,}15 + 0{,}35 \cdot (\text{blending}/100)$.
- Glatte Gewichte:
  - $w_S = 1 - \operatorname{smoothstep}(\max(0, m - b_w), m, Y)$
  - $w_H = \operatorname{smoothstep}(m, \min(1, m + b_w), Y)$
  - $w_M = \max(0, 1 - w_S - w_H)$
- Je Zone $z \in \{S, M, H\}$ wird aus `(hue, sat)` ein Farb-Offset in Oklab $(a_z, b_z) = (\cos h_z, \sin h_z) \cdot (\text{sat}_z / 100) \cdot 0{,}10$ sowie ein Luminanz-Shift $\Delta L_z = (\text{lum}_z / 100) \cdot 0{,}15$ gewichtet mit $w_z$ addiert (Highlight- & Schwarzpunkt-Rolloff an $L=0$ und $L=1$ verhindert Clipping).

### 4.5 `portraitBokeh` (`A86`, M4)

- Bilinear hochskalierte Motiv-Matte $\alpha(\mathbf{p}) \in [0, 1]$ (`1` = Motiv, `0` = Hintergrund), weich geformt über `edgeFeather`.
- Hintergrund-Maske $w_{\text{bg}} = 1 - \alpha(\mathbf{p})$.
- Separabler gewichteter Gauß-/Scheiben-Blur (nutzt denselben 4-Slot-FBO-Pool aus `A76`, Gewichtung durch $w_{\text{bg}}$ verhindert Motiv-Ausbluten in den Hintergrund = *Foreground-aware background blur*!), anschließend `bgExposure` und `bgSaturation` linear nach $w_{\text{bg}}$ gemischt.

---

## 5. Sicherheits- & Datenschutz-Checkliste (`A46`, `A47`, `A60`, `A88`)

1. `write_guard.rs` erlaubt weiterhin **nur** die explizit freigegebenen Module; Proofing-Daten (`proofing_store.rs`) schreiben ausschließlich über `fs_atomic::write_atomic` in `<config>/proofing/` und niemals in Foto-Wurzeln.
2. `PC_PROOFING=true` erfordert zwingend `PC_PROOFING_PASSWORD` (Fail Closed beim Serverstart ohne Passwort!) und ist standardmäßig `false`.
3. Proofing-Routen liefern niemals Dateisystem-Pfade, EXIF-GPS-Daten, Rohdateien oder unskalierte Originale aus; Kommentare sind auf ≤ 500 Zeichen begrenzt, per `textContent` gerendert und strikt gegen Rate-/Body-Limits geschützt.
4. Das gebündelte Segmentierungs-ONNX-Modell in M4 wird samt Lizenztext über `pnpm notices` in `THIRD-PARTY-NOTICES.txt` nachgewiesen (`notices:check` grün).
