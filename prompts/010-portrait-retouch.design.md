# Design 010: Portrait- & Beauty-Retusche-Suite

> **Status:** Freigegeben nach Abstimmung mit Marc am 01.01.2027 · **Basis:** Photo Commander `v2.0.0` (`main`, inkl. `009-masks-and-portrait`)
> **Vorläufer:** [`001-mvp.design.md`](001-mvp.design.md) (`E1–E20`), [`002-lightroom-evolution.design.md`](002-lightroom-evolution.design.md) (`A46–A62`, `E21–E34`), [`009-masks-and-portrait.design.md`](009-masks-and-portrait.design.md) (`A63–A70`, `E35–E40`) und [`docs/architecture.md`](../docs/architecture.md) (`A1–A70`).
> **Umsetzungsplan:** [`010-portrait-retouch.plan.md`](010-portrait-retouch.plan.md).

---

## 1. Ziel, Umfang & Leitprinzipien

Auf Basis des in `v2.0.0` geschaffenen Masken-, Oklab- und FaceMesh-Fundaments (`009`, inkl. fertiger Zahnaufhellung) erweitert Design `010` Photo Commander um **8 weitere, nicht-destruktive Retusche-Funktionen**:

1. **Augen aufhellen** (Sklera klären, sanft aufhellen, Iris-Klarheit & Fanglicht-Schutz)
2. **Einzelne Pickel entfernen** (beleuchtungsangepasstes Patch-Healing & Clone, Auto-Quelle + optionaler Pickel-Scan)
3. **Haut glätten** (2-Band-Frequenztrennung mit Poren-Erhalt, Hautton-Ausgleich & Glanz-Kontrolle)
4. **Augenringe reduzieren** (wangenkalibrierte Aufhellung, Farbausgleich & weicher Tränenrinnen-Übergang)
5. **Falten reduzieren** (selektives Tal-Aufhellen / *Auto-Micro-Dodge* in 5 einzeln schaltbaren Gesichtszonen)
6. **Gesichtskonturen verändern** (hintergrundschonende, diffeomorphe $C^2$-Verformung über semantische Gesichts-Regler)
7. **Schnelle Porträtoptimierung** (1-Klick-Orchestrierung mit Master-Intensität & Personen-Auswahl)
8. **Professionelle Beauty-Retusche** (6-Stufen-Studio-Workflow inkl. 3D Dodge & Burn, Lippen-Pflege, Stil-Vorlagen & Smart-Batch-Profile)

### Verbindliche Leitprinzipien

1. **4 orthogonale Kern-Bausteine statt 8 Insellösungen:** Nur 4 neue, generisch komponierbare Bildoperationen (`spotHeal`, `skinSmooth`, `wrinkleReduce`, `faceContour`); alle übrigen Funktionen kombinieren bestehende und neue Bausteine transparent im offenen JSON-Sidecar.
2. **Absoluter Original-Schutz & `v2.0.0`-Vorwärtskompatibilität (`A46`, `A50`, `A63`):** `sidecar-v1.schema.json` bleibt `version: 1`. Keine neue schreibende Dateisystem-Logik (`write_guard.rs` unverändert). Neue Sidecars öffnen auch in `v1.2.0` und `v2.0.0` fehlerfrei ohne `InvalidSidecar`.
3. **0 neue ML-Modelle, 0 C/C++-Abhängigkeiten (`A68`, `A70`):** Alle 8 Funktionen speisen sich aus dem bereits gebündelten YuNet (227 KB, MIT) + MediaPipe FaceMesh 468-Punkt-Modell (2,35 MB, Apache-2.0) in reinem Rust (`tract-onnx`).
4. **Strikte Trennung von Detektion und Rendering (`A65`):** Ein einziger lokaler Analyse-Durchlauf (~22–43 ms) erzeugt kompakte, diffbare Vektor-Geometrie & Kalibrierungswerte im JSON; Thumbnails, 60-fps-WebGL2-Vorschau und 61-MP-Export führen null ML aus.
5. **Pixelparität (`A54`) & Natürlichkeit:** Rust `f32`, WebGL2 `highp float` und Canvas2D weichen maximal `≤ 1/255` gegen `tests/edit-vectors.json` ab. Alle Vorgaben sind konservativ und respektieren alle Hauttöne (Fitzpatrick I–VI) sowie warmes Umgebungslicht.

**Bewusst nicht in diesem Ausbau:**
- Kein freier Verflüssigen-Pinsel (Freehand Liquify) — zunächst ausschließlich semantische Landmark-Regler (`faceContour` bleibt architektonisch später um freie Pinsel-Strokes erweiterbar).
- Keine generativen KI-Modelle oder Cloud-APIs; alle Pixel stammen deterministisch aus dem Originalfoto.

---

## 2. Architektur- und Design-Entscheidungen (`A71–A78`, `E41–E46`)

### Architektur (`A71–A78`, Erweiterung von `docs/architecture.md`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A71 | **Gemeinsamer Single-Pass-Gesichtsanalysator (`extract_faces` in `image/detect/faces.rs`)** | YuNet + MediaPipe FaceMesh laufen einmalig pro Anfrage (~22–43 ms) und liefern pro Gesicht 468 Landmarks, Sklera-Referenz `(L_sclera, b_sclera)` und Wangen-/Stirn-Hautreferenz `(L_skin, a_skin, b_skin)`. Alle Ziel-Detektoren (`teeth`, `eyes`, `iris`, `blemishes`, `skin`, `underEyes`, `wrinkles`, `lips`, `dodgeBurn`, `faceContour`, `quickPortrait`, `beautySuite`) teilen dieselben erkannten Gesichter ohne Mehrfach-Inferenz und ohne feste Hautton-RGB-Schwellen. |
| A72 | **Beleuchtungsangepasstes Patch-Healing (`op: "spotHeal"`) via 2D-Oklab-Ebenenabgleich** | 16 deterministische Ring-Samples auf $r = 1{,}05 R$ um Ziel & Quelle fitten eine geschlossene 2D-Beleuchtungsebene pro Oklab-Kanal $(L, a, b)$. Erhält echte Hautporen, liefert nahtlose Übergänge auch auf gekrümmten Wangen, sichert `≤ 1/255`-Parität zwischen Rust/WebGL2/Canvas2D und bearbeitet auf 61 MP nur die Spot-Bounding-Boxes (`< 2 ms`). |
| A73 | **2-Band-Frequenztrennung (`op: "skinSmooth"`) via separablem Cross-Bilateral-Filter in Oklab** | Trennt feine Hautporen ($H = I - I_{\text{fein}}$) von großflächiger Unruhe ($I_{\text{grob}}$) und glättet Oklab-$(a, b)$-Farbflecken unabhängig von der Luminanz. Kantenschutz (`edgeProtect`) schützt Wimpern, Brauen, Nasenflügel und Brillen; `shineReduce` mattiert Glanzstellen auf Stirn/Nase. Nutzt gepaddetes ROI-Clipping in `mask.rs` (`A67`). |
| A74 | **Selektives Tal-Aufhellen (`op: "wrinkleReduce"`) statt Weichzeichnen** | Teilt den separablen Bilateral-Kern aus `A73` und hebt ausschließlich dunkle Faltentäler $v = \max(0, L_{\text{grob}} - L_{\text{fein}})$ mit anatomischem Tiefenschutz (`depthProtect`) und harter Obergrenze (`0.75`) an (*Auto-Micro-Dodge*), während glatte Haut und Poren unverändert bleiben. |
| A75 | **Kompakt-gestütztes diffeomorphes $C^2$-Warp-Feld (`op: "faceContour"`)** | Semantische Gesichts-Regler kompilieren deterministisch auf analytische Radial-/Push-Kerne mit streng kompaktem Träger $w(r) = (1 - (r/R)^2)^3$ ($w = 0$ für $r \ge R$ → garantiert unverzerrter Hintergrund) und Faltfreiheits-Schranken ($|\mathbf{d}| \le 0{,}35 R$, $|k| \le 0{,}25$). Nutzt `RenderQuality::Fast` (bilinear = WebGL2) und `High` (Catmull-Rom-bikubisch im Export). |
| A76 | **WebGL2-FBO-Pool-Erweiterung (3 → 4 Farbslots) & Overlay-Mitverformung** | Maskierte 2-Pass-Cross-Bilateral-Filter lesen gleichzeitig das Original als Guide und schreiben in Zwischen-/Zieltexturen (4 Farbslots vermeiden Aliasing). `transformOverlayGeom` verformt zudem aktive `O`-Masken-Overlays durch `faceContour` mit. |
| A77 | **`v2.0.0`-sicheres `retouchRole`-Metafeld & abwärtskompatible `DetectMasksResponse`** | `v2.0.0` lehnt unbekannte Strings in `masked.params.role` mit `InvalidSidecar` ab. Deshalb bleibt `role` im `v2.0.0`-Enum (`"teeth" \| "eyes" \| "sky" \| "custom"`), während neue spezialisierte UI-Rollen in `masked.params.retouchRole` stehen (ignoriert von `v2.0.0`, erhalten beim Roundtrip). Ab `v2.1+` akzeptiert `opt_mask_role` unbekannte `role`-Strings zusätzlich tolerant als `MaskRole::Custom`. `DetectMasksResponse` ergänzt `suggestedOps: EditOp[]` bei Erhalt von `suggestedOp`. |
| A78 | **Koordinatenfreie Smart Portrait Profiles für Stapelverarbeitung** | Bildgebundene Masken werden beim normalen Kopieren/Preset-Speichern ausgespart (`E40`). Smart Portrait Profiles speichern nur Intensitäts-Rezepte (z. B. *Natürlich*, *Studio*, *Editorial*) und wenden sie per lokaler Gesichtserkennung individuell auf jedes Zielportrait an (Desktop, Server & MCP). |

### Design-Entscheidungen (`E41–E46`, Erweiterung von `009-masks-and-portrait.design.md`)

| Nr. | Frage | Entscheidung |
|---|---|---|
| E41 | **Kanonische Kettenposition verhindert Masken-Drift** | Retusche-Funktionen ordnen neu erzeugte Schritte in der Reihenfolge `spotHeal` → `masked` (Haut, Augenringe, Falten, Augen/Iris, Zähne, Lippen, 3D Dodge & Burn) → `faceContour` ein. Dadurch verformt `faceContour` bereits retuschierte Bereiche nahtlos mit, ohne dass Masken abwandern. |
| E42 | **Augen-Workflow (`M1`) auf bestehendem Masken-System** | `+ Augen` (Auto & Klick-Fallback) erzeugt eine `role: "eyes"`-Maske mit 4 klaren Reglern: **Augenweiß klären**, **Aufhellen**, **Iris-Klarheit** und **Lichtstimmung erhalten** (sowie optional separater Iris-Veredelung im Beauty-Modus). |
| E43 | **Pickel-Werkzeug (`M2`) mit Lightroom-Kürzel `q`** | Taste `q` startet/beendet das Pickel-Werkzeug; 1 Klick heilt mit automatisch gewählter sauberer Nachbarstelle, Ziel- und Quellkreis sind auf der Bühne verschiebbar, Größe über `,` / `.` und `Alt+Scroll`, `Shift+q` schaltet Pin-Markierungen um. |
| E44 | **Zonen-Steuerung bei Falten (`M4`)** | 5 benannte Zonen (*Stirn*, *Zornesfalte*, *Krähenfüße*, *Nasolabialfalten*, *Marionettenfalten*) sind einzeln schalt- und dosierbar mit Bühnen-Hover-Vorschau (`E39`), damit Charakter und Lachfältchen erhalten bleiben. |
| E45 | **Porträt-Studio: „Schnell“ vs. „Profi“ (`M6`, Kürzel `Shift+p`)** | Dedizierte Sektion „Porträt“ mit Umschalter **Schnell** (1-Klick-Optimierung, Master-Intensität 0–100 %, Schnell-Schalter, Gruppenfoto-Personenfilter, 1-Klick 100-%-Gesichtszoom) und **Profi** (6-Stufen-Beauty-Panel inkl. 3D Dodge & Burn, Stil-Vorlagen *Natürlich / Studio / Editorial* und 1-Klick „Als Retusche-Variante erstellen“). |
| E46 | **Konfliktfreie Tastatur & `Esc`-Kette** | Neue Kürzel im `viewer`-Kontext: `q` (`editor.spotHeal`), `Shift+q` (`editor.spotPins`), `Shift+p` (`editor.portrait`). Alle gegen `keymap.base.json` konfliktfrei geprüft. `Esc` beendet aktive Retusche-Werkzeuge (`spotHeal`, `maskTool`) als ersten Schritt vor `crop`. |

---

## 3. Sidecar-Schema-Erweiterung (`sidecar-v1.schema.json`, weiterhin `version: 1`)

### 3.1 `masked.params.retouchRole` (M1, `A77`)

Optionales UI-Metafeld (ausgeschlossen von `known_edit_hash`):
`"skin" | "underEyes" | "wrinkles" | "iris" | "lips" | "dodge" | "burn"`.

### 3.2 `op: "spotHeal"` (M2, Top-Level, verboten in `masked.ops`)

| Feld | Grenzen & Defaults |
|---|---|
| `spots` | Array, max. **64** Einträge |
| `spot.id` | nicht-leerer String |
| `spot.enabled` | `bool` (Default `true`) |
| `spot.mode` | `"heal" \| "clone"` (Default `"heal"`) |
| `spot.target` | `[x, y]` in `[-0.25, 1.25]` |
| `spot.source` | `[x, y]` in `[-0.25, 1.25]` |
| `spot.radius` | `0.001..=0.15` (relativ zu `max(W, H)`, `A70`) |
| `spot.feather` | `0.0..=1.0` (Default `0.35`) |
| `spot.opacity` | `0.0..=100.0` (Default `100.0`) |

### 3.3 `op: "skinSmooth"` (M3, erlaubt in `masked.ops` & Top-Level)

| Feld | Grenzen & Defaults |
|---|---|
| `smoothness` | `0.0..=100.0` (Default `0.0`) |
| `texturePreserve` | `0.0..=100.0` (Default `65.0`) |
| `colorEvenness` | `0.0..=100.0` (Default `0.0`) |
| `shineReduce` | `0.0..=100.0` (Default `0.0`) |
| `radius` | `0.5..=4.0` (Default `1.5`, skaliert auf `ref_long_side = 2000`) |
| `edgeProtect` | `0.0..=100.0` (Default `60.0`) |

### 3.4 `op: "wrinkleReduce"` (M4, erlaubt in `masked.ops` & Top-Level)

| Feld | Grenzen & Defaults |
|---|---|
| `strength` | `0.0..=100.0` (Default `0.0`) |
| `radius` | `0.8..=3.5` (Default `1.8`, skaliert auf `ref_long_side = 2000`) |
| `depthProtect` | `0.0..=100.0` (Default `65.0`) |
| `texturePreserve` | `0.0..=100.0` (Default `75.0`) |
| `colorEven` | `0.0..=100.0` (Default `25.0`) |

### 3.5 `op: "faceContour"` (M5, Top-Level, verboten in `masked.ops`)

| Feld | Grenzen & Defaults |
|---|---|
| `faces` | Array, max. **16** Gesichter |
| `face.id` | nicht-leerer String |
| `face.enabled` | `bool` (Default `true`) |
| `face.anchors` | Objekt mit 16 normierten Landmark-Punkten `[x, y]` in `[-0.25, 1.25]` + `faceWidth` (`0.02..=2.0`), `rollRad` (`-π..=π`) |
| `face.sliders` | Alle optional in `-100.0..=100.0` (Default `0.0`): `jawSlim`, `cheekWidth`, `chinLength`, `chinWidth`, `foreheadHeight`, `eyeSize`, `eyeSpacing`, `eyeTilt`, `noseWidth`, `noseBridge`, `noseLift`, `mouthWidth`, `lipFullness`, `smile` |

---

## 4. Mathematische Spezifikation (`A54`, Rust ↔ WebGL2 ↔ Canvas2D)

### 4.1 `spotHeal` — Oklab-Ebenenabgleich (`A72`)

Für jeden aktiven Spot mit Zentrum $\mathbf{t}$, Quelle $\mathbf{s}$, Radius $R$ (in aspektkorrigierten Koordinaten $\mathbf{p} = (u s_x, v s_y)$):
1. **Ring-Samples ($k = 0 \dots 15$):** $\theta_k = \frac{2\pi k}{16}$, Versatz $\mathbf{o}_k = 1{,}05 R (\cos \theta_k, \sin \theta_k)$.
   Abtastung in Oklab: $\mathbf{d}_k = \text{Oklab}(I(\mathbf{t} + \mathbf{o}_k)) - \text{Oklab}(I(\mathbf{s} + \mathbf{o}_k))$.
2. **Geschlossene 2D-Ebenen-Anpassung** (orthogonal auf dem gleichmäßigen Kreisring — keine Matrix-Inversion nötig!):
   $$\mathbf{c}_0 = \frac{1}{16}\sum_{k=0}^{15} \mathbf{d}_k, \qquad \mathbf{c}_x = \frac{2}{16 \cdot 1{,}05 R}\sum_{k=0}^{15} \mathbf{d}_k \cos\theta_k, \qquad \mathbf{c}_y = \frac{2}{16 \cdot 1{,}05 R}\sum_{k=0}^{15} \mathbf{d}_k \sin\theta_k$$
3. **Pixel-Rekonstruktion** für $\|\mathbf{p} - \mathbf{t}\| < R$ mit $\Delta \mathbf{p} = \mathbf{p} - \mathbf{t}$:
   - `clone`: $c_{\text{patch}} = I(\mathbf{s} + \Delta \mathbf{p})$.
   - `heal`: $\text{lab}' = \text{Oklab}(I(\mathbf{s} + \Delta \mathbf{p})) + \mathbf{c}_0 + \mathbf{c}_x \Delta p_x + \mathbf{c}_y \Delta p_y$, dann $c_{\text{patch}} = \text{oklab\_to\_linear\_rgb}(\max(L', 0), a', b')$.
   - Blendgewicht $w = (1 - \text{smoothstep}(R(1 - f),\; R,\; \|\Delta \mathbf{p}\|)) \cdot (\text{opacity}/100)$.

### 4.2 `skinSmooth` — 2-Band Cross-Bilateral-Frequenztrennung (`A73`)

1. Skaliertes grobes $\sigma_c = \text{clamp}(\text{radius} \cdot 3{,}0 \cdot \frac{\max(W, H)}{2000},\; 0{,}8,\; 24{,}0)$; feines $\sigma_f = \max(0{,}5,\; 0{,}25 \cdot \sigma_c)$.
2. Kantenschutz-Schwelle in Oklab: $\sigma_r = \text{mix}(0{,}22,\; 0{,}045,\; \text{edgeProtect}/100)$.
3. **Separabler Cross-Bilateral-Pass (H dann V)** mit räumlichem Gaußgewicht $w_s(k)$ ($k = 0 \dots \lceil 2{,}5 \sigma \rceil$) und Oklab-Distanzgewicht $w_r(\mathbf{x}, \mathbf{q}) = \exp(-\|\text{lab}(\mathbf{x}) - \text{lab}(\mathbf{q})\|^2 / (2 \sigma_r^2))$ liefert $\text{lab}_{\text{coarse}}$ und $\text{lab}_{\text{fine}}$.
4. **Rekombination in Oklab:**
   - $H_L = L_{\text{in}} - L_{\text{fine}}$ (feine Poren).
   - $L_{\text{smooth}} = L_{\text{coarse}} + (\text{texturePreserve}/100) \cdot H_L$.
   - $L' = \text{mix}(L_{\text{in}},\; L_{\text{smooth}},\; \text{smoothness}/100)$.
   - Glanz-Dämpfung: $w_{\text{shine}} = \text{smoothstep}(0{,}72,\; 0{,}90,\; L_{\text{in}}) \cdot (\text{shineReduce}/100) \cdot 0{,}65$; $L'' = \text{mix}(L',\; \min(L', L_{\text{coarse}}),\; w_{\text{shine}})$.
   - Chroma-Ausgleich: $(a', b') = \text{mix}((a_{\text{in}}, b_{\text{in}}),\; (a_{\text{coarse}}, b_{\text{coarse}}),\; \max(\text{smoothness}, \text{colorEvenness})/100)$.

### 4.3 `wrinkleReduce` — Selektives Tal-Aufhellen (`A74`)

Mit demselben separablen Bilateral-Paar $(\text{lab}_{\text{coarse}}, \text{lab}_{\text{fine}})$:
1. Tal-Tiefe $v = \max(0{,}0,\; L_{\text{coarse}} - L_{\text{fine}})$.
2. Strukturschutz-Gate gegen echte anatomische Kanten:
   $t_{\text{hi}} = \text{mix}(0{,}28,\; 0{,}08,\; \text{depthProtect}/100)$, $w_{\text{struct}} = 1 - \text{smoothstep}(0{,}5 \cdot t_{\text{hi}},\; t_{\text{hi}},\; v)$.
3. Poren-schonendes Aufhellen:
   $L_{\text{lift}} = v \cdot w_{\text{struct}} \cdot (\text{strength}/100) \cdot 0{,}75$, $L' = L_{\text{in}} + L_{\text{lift}}$.
4. Sanfte Chroma-Angleichung nur innerhalb des Tals:
   $w_c = \text{clamp}(v / 0{,}08,\; 0,\; 1) \cdot w_{\text{struct}} \cdot (\text{colorEven}/100)$, $(a', b') = \text{mix}((a_{\text{in}}, b_{\text{in}}),\; (a_{\text{coarse}}, b_{\text{coarse}}),\; w_c)$.

### 4.4 `faceContour` — Kompakt-gestützte $C^2$-Kerne (`A75`)

Für jeden aktiven Kern mit Zentrum $\mathbf{c}$ und Radius $R$ in aspektkorrigierten Koordinaten, $q = \|\mathbf{p} - \mathbf{c}\| / R$:
- Falloff $w(q) = \begin{cases} (1 - q^2)^3 & q < 1 \\ 0 & q \ge 1 \end{cases}$
- **Push-Kern** (Verschiebung $\mathbf{d}$, $\|\mathbf{d}\| \le 0{,}35 R$): $\mathbf{p}_{\text{src}} \leftarrow \mathbf{p}_{\text{src}} - w(q) \cdot \mathbf{d}$.
- **Scale-Kern** (Faktor $k$, $|k| \le 0{,}25$): $\mathbf{p}_{\text{src}} \leftarrow \mathbf{p}_{\text{src}} - k \cdot w(q) \cdot (\mathbf{p} - \mathbf{c})$.

---

## 5. Verträge: DTOs, `detect_portrait_masks` & MCP

### 5.1 Erweiterte `MaskTarget`-Werte (`model.rs` ↔ `sidecar.models.ts`)

| Meilenstein | Neue `MaskTarget`-Werte |
|---|---|
| **M1** | `"eyes"`, `"iris"` (zusätzlich zu bestehendem `"teeth"`) |
| **M2** | `"blemishes"` |
| **M3** | `"skin"`, `"underEyes"` |
| **M4** | `"wrinkles"` |
| **M5** | `"faceContour"` |
| **M6** | `"lips"`, `"dodgeBurn"`, `"quickPortrait"`, `"beautySuite"` |

### 5.2 Abwärtskompatible Antwort (`DetectMasksResponse`, `A77`)

- `method: 'seed' | 'autoFace'`
- `regions: DetectedMaskRegion[]`
- `suggestedOp: EditOp | null` *(bleibt erhalten für bestehende Clients: erstes/einzelnes vorgeschlagenes Op)*
- `suggestedOps?: EditOp[]` *(neu ab M1: vollständige geordnete Op-Liste für Mehr-Op-Workflows wie `quickPortrait` / `beautySuite`; bei Einzel-Zielen `[suggestedOp]` bzw. `[]`)*
- Optionales Request-Feld ab M6: `faceIndices?: number[]` (Auswahl einzelner Gesichter bei Gruppenfotos) und `intensity?: number` (`0..100`).

### 5.3 MCP (`src-tauri/mcp/src/tools.rs`, `A60`, `A69`)

- `detect_portrait_masks` bleibt **strikt Read-Only** (auch ohne `--writable` verfügbar) und akzeptiert sukzessive alle neuen `target`-Werte.
- Schreibende Anwendung erfolgt unverändert über `update_edit_ops`, `create_variant` und `batch_apply_ops` (nur mit `--writable`).
