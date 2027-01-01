# Design 009: Generische Masken, lokale Zahnaufhellung & MCP

> **Status:** Entwurf nach Abstimmung mit Marc am 01.01.2027 · **Basis:** Photo Commander `v1.2.0` (`main`, inkl. `002-lightroom-evolution`)
> **Vorläufer:** [`001-mvp.design.md`](001-mvp.design.md) (`E1–E20`), [`002-lightroom-evolution.design.md`](002-lightroom-evolution.design.md) (`A46–A62`, `E21–E34`) und [`docs/architecture.md`](../docs/architecture.md) (`A1–A62`).
> **Umsetzungsplan:** [`009-masks-and-portrait.plan.md`](009-masks-and-portrait.plan.md).

---

## 1. Ziel, Problemstellung & Leitprinzipien

### 1.1 Ausgangsproblem: Unsichtbare Zahnaufhellung bei Portraits

Bei Portraits (insbesondere bei warmem Innen-/Kerzenlicht, wie im Referenzfoto) besteht oft der Wunsch, Zähne dezent aufzuhellen, **ohne dass ein Betrachter die Bearbeitung bemerkt**. Naive Verfahren scheitern an vier Effekten:

1. **Umgebungslicht-Falle (Ambient-Mismatch):** Im warmen Kunst- oder Kerzenlicht tragen Haut, Wand und Zähne denselben warmen Farbstich. Pauschales Entsättigen oder Kühlen Richtung D65-Weiß erzeugt sofort künstliche „Leuchtzähne“ (*Chiclets-Effekt*).
2. **Verlust der Zahntiefe:** Hellt eine grobe Mundmaske auch dunkle Zahnzwischenräume, Mundwinkel und den Oberlippenschatten auf, verschwindet die Plastizität („Mundschutz-Optik“).
3. **Masken-Bluten auf Lippen & Zahnfleisch:** In einem normalen Portrait ist die Zahnreihe in der Vorschau oft nur ~80–150 px breit und ~15–30 px hoch. Schon 1–2 px Überstand vergrauen Lippen- und Zahnfleischränder sichtbar.
4. **Glanzlicht-Clipping:** Speichelreflexe auf dem Zahnschmelz (und an der Unterlippe) brennen bei linearem Helligkeits-Schub aus.

### 1.2 Strategisches Ziel: Generisches Masken-Fundament statt Insellösung

Statt eine isolierte Spezial-Operation nur für Zähne zu bauen, erhält Photo Commander ein **generisches, nicht-destruktives Masken-System** nach denselben Leitprinzipien wie `002-lightroom-evolution`:

1. **Originale sind heilig (`A46`):** Alle Masken und lokalen Bearbeitungen liegen ausschließlich in den offenen JSON-Seitendateien (`<foto>.json` / `<foto>.<nn>.json`).
2. **100 % abwärts- und vorwärtskompatibel (`A50`):** `sidecar-v1.schema.json` bleibt `version: 1`; ältere Photo-Commander-Versionen dürfen maskierte Operationen niemals versehentlich global anwenden.
3. **Auflösungsunabhängigkeit & Pixelidentität (`A54`):** Masken rendern auf 256-px-Thumbnails, 60-fps-WebGL2-Vorschau (`1600u`/`2560u`) und 61-MP-RAW-Export ohne Skalierungsartefakte und mit ≤ 1/255 Abweichung zwischen Rust und WebGL2/TS.
4. **Ein Kern, drei Hüllen (`A2`) — lokal & offline:** Erkennung (lokal ohne Cloud), Rendering und MCP-Steuerung leben in reinem Rust in `pc_lib`, sodass Desktop, Docker/NAS-Server (C++-freies `Dockerfile`) und `photo-commander-mcp` identisch funktionieren.
5. **Einfachheit in der Bedienung:** „Zähne aufhellen“ ist der erste polierte Workflow mit 1-Klick-Start und 3 klaren Reglern — unter der Haube nutzt er ausschließlich das allgemeine Masken- und Oklab-System, das später ebenso für Augen, Haut, Himmel, Vignette oder freie Pinselretusche dient.

**Fehlschlag, auch wenn es technisch läuft:**
- Zähne wirken bei Kerzenlicht kaltweiß/blaustichig oder flach ohne Zahnzwischenräume.
- Eine ältere Photo-Commander-Version (`v1.2.0`) wendet eine maskierte Op (z. B. `exposure`) fälschlich auf das ganze Bild an.
- Eine 61-MP-Export-Datei zeigt Treppen/Blockartefakte an der Maskenkante oder vervielfacht den RAM-Bedarf außerhalb von `Budget` (`A17`).
- WebGL2-Live-Vorschau und Rust-Export weichen sichtbar voneinander ab.
- Der Docker-Build für `photo-commander-server` oder `photo-commander-mcp` benötigt eine C/C++-Toolchain.

**Bewusst nicht in diesem Ausbau:**
- Keine Cloud-APIs oder externen CLI-Programme.
- Keine generativen KI-Veränderungen (Inpainting, Zahnform-Veränderung, Haut-Neugenerierung) — ausschließlich fotografische, deterministische Farb-/Tonwert-/Schärfe-Retusche auf Originalpixeln.
- Keine geschachtelten Masken-in-Masken und keine Geometrie-Ops (`crop`, `rotate`, `flip`) innerhalb einer Maske.

---

## 2. Architektur- und Design-Entscheidungen (`A63–A70`, `E35–E40`)

### Architektur (`A63–A70`, Erweiterung von `docs/architecture.md`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A63 | **Masken als eigene Container-Op `op: "masked"` in `ops[]`** (kein Top-Level-`masks`-Array und kein `maskId`-Feld an bestehenden Ops) | Verhindert einen schweren Forward-Compat-Fehler (`A50`): `v1.2.0` erkennt `"masked"` als `TypedOp::Unknown`, behält es verlustfrei beim Roundtrip und überspringt es beim Rendern — statt eine maskierte `exposure`/`brightness`-Op global anzuwenden. Zudem hängen Koordinaten eindeutig an der Kettenposition vor/nach `crop`/`rotate` (`A52`), und beim Löschen bleiben keine verwaisten Masken zurück. |
| A64 | **Auflösungsunabhängige analytische SDF-Masken + Oklab-Bereichsgatter (`OklabRange`)** | Vektor-Geometrie (`polygon`, `brush`, `radial`, `linear`) + Oklab-$(L, a, b)$-Schutzbänder belegen nur ~400–1 000 Bytes lesbares, diffbares JSON (statt hunderter KB Base64-Bitmaps), sind bei 61 MP unendlich scharf und in Rust `f32` sowie WebGL2 `highp float` geschlossen identisch berechenbar (`A54`). |
| A65 | **Strikte Trennung von lokaler Detektion und Rendering** | Lokale Detektoren (M2: Smart-Seed, M4: Face-Landmarks) laufen einmalig auf der Vorschau (≤ 1600 px) und schreiben reine Vektor-Geometrie + Kalibrierungswerte ins Sidecar. Thumbnails, WebGL2-Live-Vorschau und 61-MP-Export führen null ML und null Segmentierung aus. |
| A66 | **Oklab-Punkt-Op `neutralize`** (zusätzlich zu allen 12 bestehenden Punkt-Ops + `sharpen` innerhalb von `masked.ops`) | Reduziert selektiv positives Oklab-$b$ (Gelb) und optional positives Oklab-$a$ (Rot) **oberhalb eines Umgebungslicht-Bodens (`floorB`)** plus Highlight-geschütztem Mitteltöne-Lift — verhindert künstliches Kaltweiß im Kerzenlicht und jeden Blaustich. |
| A67 | **Bounding-Box-Clipping in Rust & Multi-Pass-Maskencache in WebGL2** | In Rust überspringen lokale `polygon`/`brush`-Masken > 98 % der Bildpixel (< 6 ms bei 61 MP, 0 Bytes Vollbild-Kopie bei Punkt-Ops). In WebGL2 akkumuliert ein kleiner `R8`-Masken-Pass beliebig viele Shapes/Brush-Chunks und wird beim Ziehen von Farbreglern gecacht (60 fps). |
| A68 | **Alle lokalen Detektoren in reinem Rust in `pc_lib` (`image/detect/`)** | Wahrt `A2` („Ein Kern, drei Hüllen“) und das C++-freie `Dockerfile`: M2 ist 100 % pures Rust ohne neue Crates; M4 nutzt reines Rust ONNX-Inference (`tract-onnx` hinter Cargo-Feature `face-detect`) mit lokal gebündelten, permissiv lizenzierten Modellen (~3–5 MB, 100 % offline). |
| A69 | **Read-Only-Detektions-Tool in MCP (`detect_portrait_masks`)** | Erkennung verändert keine Dateien und steht auch im Read-Only-Standard (`A60`) bereit. Anwenden erfolgt über die bestehenden Schreib-Tools (`update_edit_ops`, `create_variant`, nur mit `--writable`). |
| A70 | **Aspektkorrigierte Distanzmetrik (Normierung auf lange Bildseite)** | Analog zu `sharpen.rs` sind `feather` und `radius` relativ zu `max(width, height)` definiert — garantiert kreisrunde Pinsel und gleichmäßiges Feathering bei jedem Seitenverhältnis. |

### Design-Entscheidungen (`E35–E40`, Erweiterung von `002-lightroom-evolution.design.md`)

| Nr. | Frage | Entscheidung |
|---|---|---|
| E35 | **Editor-Integration** | Neue einklappbare Gruppe **„Masken“** im Editor-Panel (`editor-panel.html`) mit Schnellstart-Knöpfen (`+ Zähne`, `+ Pinsel`, `+ Radial`, `+ Verlauf`) und Maskenliste (Sichtbarkeit, Auswählen, Umbenennen, Löschen). |
| E36 | **Einfache Portrait-UX auf generischem Kern** | Optionales UI-Metafeld `role` (`"teeth" \| "eyes" \| "sky" \| "custom"`) an `masked.params` (ohne Einfluss auf Pixel/Hash): Bei `role: "teeth"` zeigt das Panel oben die 3 intuitiven Regler **Entgelben**, **Aufhellen**, **Lichtstimmung erhalten** mit subtilen Defaults (`35 / 15 / 40`); darunter lassen sich beliebige generische Regler und Oklab-Bereichsgatter aufklappen. |
| E37 | **Effektives Masken-Overlay (`O`)** | Taste `O` (und Toggle im Masken-Panel) blendet im WebGL2-Canvas die **tatsächlich wirksame Maske** ($m_{\text{geo}} \cdot w_{\text{range}}$) als halbtransparente Überlagerung ein; `Shift+O` wechselt zwischen Rot, Cyan und S/W-Alpha. Der Nutzer sieht direkt, dass Lippen, Zahnfleisch und Zahnzwischenräume geschützt bleiben. |
| E38 | **Bühnen-Overlay, Pinselgröße & `Esc`-Kette** | Neue Bühnen-Komponente `mask-overlay` (analog zu `crop-overlay`) für 1-Klick-Seed, `+`/`-`-Pinsel (`Alt` gedrückt kehrt temporär um), Radial-/Verlaufs-Griffe. Pinselgröße über `,` / `.` und `Alt+Scroll` (vermeidet Kollision mit `[` / `]` für Drehen!). `Esc` beendet den Masken-Werkzeugmodus als ersten Schritt vor `crop` und `fit` (`esc-step.ts`). |
| E39 | **Gruppenfotos (mehrere Gesichter)** | Mehrere erkannte Münder werden als benannte `shapes` (oder separate `masked`-Ops) angelegt, einzeln ein-/ausschaltbar mit Hover-Vorschau auf der Bühne. |
| E40 | **Kopieren/Einfügen & Presets** | Beim Kopieren von Bearbeitungen (`Mod+Alt+C`, `E32`) sind bildkoordinaten-gebundene `masked`-Ops wie `crop` standardmäßig abgewählt, können aber explizit mitkopiert werden. |

---

## 3. Offenes Sidecar-Schema (`sidecar-v1.schema.json`, Erweiterung)

Das Sidecar-Format bleibt **`version: 1`**. Die bestehende Struktur von `PhotoSidecarFile` und `EditOp` bleibt unverändert; es kommen die zwei neuen bekannten `op`-Typen **`masked`** und **`neutralize`** hinzu.

### 3.1 Beispiel einer generischen Zahnaufhellungs-Maske in `<foto>.json`

```json
{
  "id": "op_m1",
  "op": "masked",
  "enabled": true,
  "label": "Zähne aufhellen",
  "params": {
    "role": "teeth",
    "opacity": 100,
    "invert": false,
    "mask": {
      "shapes": [
        {
          "id": "sh_1",
          "kind": "polygon",
          "mode": "add",
          "enabled": true,
          "strength": 1.0,
          "feather": 0.004,
          "points": [
            [0.442, 0.405], [0.458, 0.398], [0.482, 0.401],
            [0.498, 0.412], [0.480, 0.419], [0.454, 0.416]
          ]
        },
        {
          "id": "sh_2",
          "kind": "brush",
          "mode": "subtract",
          "enabled": true,
          "strength": 1.0,
          "radius": 0.006,
          "softness": 0.6,
          "points": [[0.495, 0.411], [0.498, 0.413]]
        }
      ],
      "range": {
        "l": { "min": 0.24, "max": 0.94, "feather": 0.08 },
        "a": { "max": 0.072, "feather": 0.025 }
      }
    },
    "ops": [
      {
        "id": "sub_1",
        "op": "neutralize",
        "enabled": true,
        "params": {
          "yellowReduce": 35,
          "redReduce": 0,
          "floorB": 0.041,
          "warmthPreserve": 40,
          "lift": 15
        }
      }
    ]
  }
}
```

### 3.2 Weitere Anwendungsfälle auf demselben Schema (ohne Schema-Änderung)

- **Himmel abdunkeln:** `shapes: [{ kind: "linear", x0: 0.5, y0: 0.0, x1: 0.5, y1: 0.55 }]`, `range: { b: { max: -0.02, feather: 0.04 } }`, `ops: [{ op: "exposure", params: { ev: -0.6 } }, { op: "saturation", params: { value: 15 } }]`.
- **Vignette:** `shapes: [{ kind: "radial", cx: 0.5, cy: 0.5, rx: 0.45, ry: 0.42, angle: 0, feather: 0.65 }]`, `invert: true`, `ops: [{ op: "exposure", params: { ev: -0.5 } }]`.
- **Reine Luminanz-/Farbbereichs-Maske:** `shapes: []`, `range: { l: { min: 0.65, feather: 0.12 } }`, `ops: [{ op: "contrast", params: { value: 18 } }]`.
- **Augen aufhellen / Rötung reduzieren:** `role: "eyes"`, `shapes: [polygon_left, polygon_right]`, `ops: [{ op: "neutralize", params: { yellowReduce: 20, redReduce: 35, floorB: 0.015, warmthPreserve: 30, lift: 12 } }, { op: "sharpen", params: { amount: 25, radius: 0.8 } }]`.

### 3.3 Strenge Validierungsgrenzen (`src-tauri/src/image/edit/ops.rs`)

Fremde Sidecars werden wie feindliche Daten geprüft (`InvalidSidecar` bei Verstoß):

| Feld | Regeln & Sicherheitsgrenzen |
|---|---|
| `masked.opacity` | endlich, `0.0..=100.0` (Default `100.0`) |
| `masked.invert` | `bool` (Default `false`) |
| `masked.role` | optional `"teeth" \| "eyes" \| "sky" \| "custom"` (Default `None`; **nicht** Teil von `known_edit_hash`) |
| `mask.shapes` | Array, max. **32** Einträge; jeder Eintrag hat `id` (nicht leer), `enabled` (Default `true`), `mode` (`"add" \| "subtract" \| "intersect"`, Default `"add"`), `strength` (`0.0..=1.0`, Default `1.0`) |
| `shape.polygon` | `points`: **3..=64** Paare `[x, y]` in `[-0.25, 1.25]`; `feather`: `0.0..=0.25` (Default `0.004`) |
| `shape.brush` | `points`: **1..=256** Paare `[x, y]` in `[-0.25, 1.25]`; `radius`: `0.0005..=0.25`; `softness`: `0.0..=1.0` (Default `0.5`) |
| `shape.radial` | `cx, cy` in `[-0.5, 1.5]`; `rx, ry` in `0.001..=2.0`; `angle` in `-180.0..=180.0` (Default `0.0`); `feather` in `0.0..=1.0` (Default `0.5`) |
| `shape.linear` | `x0, y0, x1, y1` in `[-0.5, 1.5]`; `hypot(x1 - x0, y1 - y0) >= 1e-4` |
| `mask.range` | optional `{ l?, a?, b? }`; je Band `{ min?, max?, feather? }`: `l` in `[0.0, 2.0]`, `a`/`b` in `[-0.5, 0.5]`, `feather` in `[0.0, 1.0]` (Default `0.05`), falls beide gesetzt `min <= max` |
| `masked.ops` | Array, max. **32** Einträge; erlaubt: alle 12 bestehenden Punkt-Ops, `neutralize`, `sharpen`, sowie unbekannte Forward-Compat-Ops; **hart verboten:** `crop`, `rotate`, `flip`, verschachteltes `masked` |
| `neutralize` | `yellowReduce`: `0.0..=100.0` (`0.0`), `redReduce`: `0.0..=100.0` (`0.0`), `floorB`: `0.0..=0.25` (`0.0`), `warmthPreserve`: `0.0..=100.0` (`40.0`), `lift`: `-100.0..=100.0` (`0.0`) |

**Kanonischer `editHash`:**
- `masked` fließt nur dann in `known_edit_hash` ein, wenn `enabled == true`, `opacity > 0.0`, mindestens eine aktive bekannte Sub-Op in `params.ops` existiert und (mindestens ein aktives `shape` oder ein aktives `range` vorhanden ist).
- UI-Metadaten (`label`, `role`, `shape.id`, `subOp.id`) gehen **nicht** in den Hash ein — Umbenennen einer Maske invalidiert keinen Thumbnail-Cache.

---

## 4. Mathematische Spezifikation (Rust `f32` ↔ WebGL2 `highp float`, `A54`)

Alle Formeln sind geschlossen und deterministisch, sodass Rust (`src-tauri/src/image/edit/`), WebGL2 (`gl-pipeline.ts`) und Canvas2D (`canvas-pipeline.ts`) maximal `≤ 1/255` abweichen (abgesichert über `tests/edit-vectors.json`).

### 4.1 Linear sRGB ↔ Oklab (Björn Ottosson)

Für lineares RGB $c = (r, g, b)$ mit $c_i^+ = \max(c_i, 0)$ (RAW-Headroom `> 1.0` bleibt monoton erhalten):
$$\begin{aligned}
l &= 0.4122214708\,r^+ + 0.5363325363\,g^+ + 0.0514459929\,b^+ \\
m &= 0.2119034982\,r^+ + 0.6806995451\,g^+ + 0.1073969566\,b^+ \\
s &= 0.0883024619\,r^+ + 0.2817188376\,g^+ + 0.6299787005\,b^+
\end{aligned}$$
Mit $(l', m', s') = (\sqrt[3]{l},\; \sqrt[3]{m},\; \sqrt[3]{s})$:
$$\begin{aligned}
L &= 0.2104542553\,l' + 0.7936177850\,m' - 0.0040720468\,s' \\
a &= 1.9779984951\,l' - 2.4285922050\,m' + 0.4505937099\,s' \\
b &= 0.0259040371\,l' + 0.7827717662\,m' - 0.8086757660\,s'
\end{aligned}$$
Rücktransformation (`oklab_to_linear_rgb`):
$$\begin{aligned}
l' &= L + 0.3963377774\,a + 0.2158037573\,b \\
m' &= L - 0.1055613458\,a - 0.0638541728\,b \\
s' &= L - 0.0894841775\,a - 1.2914855480\,b
\end{aligned}$$
Mit $(l, m, s) = (l'^3, m'^3, s'^3)$:
$$\begin{aligned}
r &= \max(0,\; +4.0767416621\,l - 3.3077115913\,m + 0.2309699292\,s) \\
g &= \max(0,\; -1.2684380046\,l + 2.6097574011\,m - 0.3413193965\,s) \\
b &= \max(0,\; -0.0041960863\,l - 0.7034186147\,m + 1.7076147010\,s)
\end{aligned}$$

### 4.2 Analytische Masken-SDFs (`A64`, `A70`)

Für Pixelmittelpunkt $(x + 0.5, y + 0.5)$ auf einem Bild $W \times H$ gilt $(u, v) = (\frac{x+0.5}{W}, \frac{y+0.5}{H})$.
Aspektkorrigierte Koordinaten (normiert auf $M = \max(W, H)$):
$$s_x = W / M, \quad s_y = H / M, \quad \mathbf{p} = (u \cdot s_x,\; v \cdot s_y)$$
Alle Stützpunkte werden gleichermaßen transformiert: $\mathbf{q}_i = (x_i \cdot s_x,\; y_i \cdot s_y)$.

1. **`polygon`** (Kanten $\mathbf{q}_i \to \mathbf{q}_{(i+1)\bmod n}$, Inigo-Quilez-Standard-SDF):
   - $d_{\text{abs}} = \min_i \|\mathbf{p} - \text{proj}_{[\mathbf{q}_i, \mathbf{q}_{i+1}]}(\mathbf{p})\|$, Vorzeichen `sign = -1` falls ungerade Schnittzahl (innen), sonst `+1` (außen).
   - $d = \text{sign} \cdot d_{\text{abs}}$.
   - Mit Feder $f = \text{feather}$:
     $$s = \begin{cases} 1 & d \le 0, f \le 10^{-6} \\ 0 & d > 0, f \le 10^{-6} \\ \text{smoothstep}(+f,\; -f,\; d) & f > 10^{-6} \end{cases}$$
2. **`brush`** (Punktliste $\mathbf{q}_0, \dots, \mathbf{q}_{k-1}$; bei $k = 1$ Punktabstand $\|\mathbf{p} - \mathbf{q}_0\|$):
   - $d = \min_{i=0}^{k-2} \|\mathbf{p} - \text{proj}_{[\mathbf{q}_i, \mathbf{q}_{i+1}]}(\mathbf{p})\|$.
   - $r_{\text{in}} = r \cdot (1 - \text{softness})$; falls $r - r_{\text{in}} \le 10^{-6}$ harter Schritt bei $d \le r$, sonst:
     $$s = 1 - \text{smoothstep}(r_{\text{in}},\; r,\; d)$$
3. **`radial`** (Zentrum $\mathbf{c}$, Halbachsen $r_x, r_y$ in normierten Koordinaten, Winkel $\theta$):
   - Rotierter relativer Vektor $\mathbf{v} = R(-\theta)((u - c_x) \cdot s_x,\; (v - c_y) \cdot s_y)$, normierte Ellipsendistanz $e = \sqrt{(v_x / (r_x s_x))^2 + (v_y / (r_y s_y))^2}$.
   - Mit $e_{\text{in}} = 1 - \text{feather}$: $s = 1 - \text{smoothstep}(e_{\text{in}},\; 1.0,\; e)$ (bei `feather <= 1e-6`: `e <= 1.0 ? 1 : 0`).
4. **`linear`** (Start $\mathbf{a} = (x_0 s_x, y_0 s_y)$, Ende $\mathbf{b} = (x_1 s_x, y_1 s_y)$):
   - $t = \frac{(\mathbf{p} - \mathbf{a}) \cdot (\mathbf{b} - \mathbf{a})}{\|\mathbf{b} - \mathbf{a}\|^2}$, $s = 1 - \text{smoothstep}(0.0,\; 1.0,\; t)$ (1 bei $\mathbf{a}$, sanft abfallend auf 0 bei $\mathbf{b}$).

**Akkumulation über alle aktiven `shapes` in Array-Reihenfolge:**
- Startwert: $m = 0.0$ falls mindestens ein aktives `shape` existiert; $m = 1.0$ falls `shapes` leer/alle deaktiviert sind (reine Bereichsmaske).
- Pro aktivem Shape mit $v = \text{clamp}(s \cdot \text{strength}, 0, 1)$:
  - `add`: $m \leftarrow \max(m,\; v)$
  - `subtract`: $m \leftarrow m \cdot (1.0 - v)$
  - `intersect`: $m \leftarrow m \cdot v$
- Danach: falls `invert == true`, $m \leftarrow 1.0 - m$.

### 4.3 Oklab-Bereichsgatter (`OklabRange`)

Aus dem **Eingangspixel** $c_{\text{in}}$ (vor Ausführung der inneren Ops!) wird $(L, a, b) = \text{rgb\_to\_oklab}(c_{\text{in}})$ berechnet. Initial $w_{\text{range}} = 1.0$. Für jede definierte Achse $(x, \text{band}) \in \{(L, l), (a, a), (b, b)\}$ mit $f = \max(\text{band.feather}, 10^{-5})$:
- Falls `band.min` gesetzt: $w_{\text{range}} \leftarrow w_{\text{range}} \cdot \text{smoothstep}(\text{min} - f,\; \text{min} + f,\; x)$
- Falls `band.max` gesetzt: $w_{\text{range}} \leftarrow w_{\text{range}} \cdot (1.0 - \text{smoothstep}(\text{max} - f,\; \text{max} + f,\; x))$

**Effektives Maskengewicht & Blending:**
$$w_{\text{eff}} = m \cdot w_{\text{range}} \cdot (\text{opacity} / 100.0)$$
$$c_{\text{out}} = c_{\text{in}} \cdot (1.0 - w_{\text{eff}}) + c_{\text{inner}} \cdot w_{\text{eff}}$$

### 4.4 Punkt-Op `neutralize` (`A66`)

Aus $(L, a, b) = \text{rgb\_to\_oklab}(c)$:
1. **Umgebungs-Wärmeboden & Entgelbung:**
   $$b_{\text{target}} = \text{floorB} \cdot (\text{warmthPreserve} / 100.0)$$
   $$b' = b - \max(0.0,\; b - b_{\text{target}}) \cdot (\text{yellowReduce} / 100.0) \cdot 0.85$$
2. **Optionale Rot-Dämpfung:**
   $$a' = a - \max(0.0,\; a) \cdot (\text{redReduce} / 100.0) \cdot 0.70$$
3. **Mitteltöne-Lift mit Schatten- und Glanzlicht-Schutz:**
   $$w_{\text{lo}} = \text{smoothstep}(0.05,\; 0.25,\; L), \qquad w_{\text{hi}} = 1.0 - \text{smoothstep}(0.76,\; 0.96,\; L)$$
   $$L' = \max(0.0,\; L + (\text{lift} / 100.0) \cdot 0.12 \cdot w_{\text{lo}} \cdot w_{\text{hi}} \cdot (1.0 - \min(L, 1.0)))$$
4. Rückkonvertierung $c' = \text{oklab\_to\_linear\_rgb}(L', a', b')$.

**Neutralitäts-Invariante:** Bei `yellowReduce == 0 && redReduce == 0 && lift == 0` ist `neutralize` ein exakter Identity-No-Op (`PreparedPointOp::from_typed` liefert `Some(None)` → 0 Abweichung).

---

## 5. Lokale Zahnerkennung in `pc_lib` (`src-tauri/src/image/detect/`)

### 5.1 Stufe B — „Smart-Seed“-Algorithmus (M2, 100 % pures Rust, 0 neue Crates)

Eingabe: Arbeitsbild (max. 1600 px lange Seite, nach allen aktiven `opsBefore`), normierter Klickpunkt `(seedX, seedY)`.

1. **Adaptiver ROI:** Ausschnitt um `(seedX, seedY)` mit Seitenlänge `clamp(0.18 * min(W, H), 96, 320)` px (am Bildrand geclampt).
2. **Oklab-Transformation** des ROI in $(L, a, b)$.
3. **Robuster Seed-Snap:** Im 9×9-Fenster um den Klickpunkt wird das Pixel mit maximalem Schmelz-Score $L - 2.5 \cdot \max(a, 0)$ als tatsächlicher Schmelz-Seed gewählt (kompensiert Klicks knapp auf eine Zahnfuge oder Lippenkante).
4. **Lokale Gewebe-Statistik im ROI:**
   - **Lippen-/Zahnfleisch-Referenz:** 80.-Perzentil von $a$ der Pixel im mittleren Helligkeitsbereich ($L \in [0.20, 0.75]$) im Umfeld des Seeds.
   - **Mundhöhlen-Schwelle:** `l_dark = max(0.10, l_seed * 0.52)`.
   - **Zahn-Affinität pro Pixel:** Kombination aus niedrigem $a$ relativ zur Lippen-Referenz ($a < a_{\text{mid}}$), ausreichender Helligkeit ($L > l_{\text{dark}}$) und geringem Farbton-Abstand zu $(a_{\text{seed}}, b_{\text{seed}})$.
5. **Geodätisches Region Growing + Morphologisches Closing:**
   - BFS/Queue-Region-Growing ab Schmelz-Seed über 8-Nachbarschaft; gestoppt an Lippen-Gradienten ($\Delta a$) und maximaler Plausibilitätsfläche (z. B. 45 % des ROI).
   - Horizontales morphologisches Closing (Kernelbreite adaptiv 3–7 px, Höhe 2–3 px) schließt enge vertikale Zahnzwischenräume zu einem glatten Zahnbogen-Polygon — die Zwischenräume schützt zur Renderzeit viel weicher das Oklab-Luma-Gate `range.l.min`!
6. **Kontur-Extraktion & Glättung:**
   - Größte zusammenhängende Komponente → Moore-Neighbor-Kontur → 1× Chaikin-Glättung → **Douglas-Peucker** auf **14–28 Punkte** (normiert in `[0, 1]²`, garantiert `3..=64`).
7. **Automatische Foto-Kalibrierung (Kern gegen künstliche Looks):**
   - `range.l.min`: 18.-Perzentil der Luminanz aller Zahnbogen-Pixel (schützt Fugen und Mundwinkel auch bei dunklem Kerzenlicht!).
   - `range.l.max`: `0.94`, `range.l.feather`: `clamp((l_p90 - l_p18) * 0.22, 0.05, 0.12)`.
   - `range.a.max`: gewichtet zwischen 90.-Perzentil-$a$ der Zahnpixel und 25.-Perzentil-$a$ des äußeren 6–10-px-Lippen-/Zahnfleisch-Saums; `range.a.feather`: `0.025`.
   - `neutralize.floorB`: `clamp(median_b_teeth * 0.85, 0.0, 0.08)` (mit Default `warmthPreserve: 40` bleiben ~34 % des warmen Szenenlichts harmonisch erhalten).
   - `feather`: `clamp(0.0025 + 0.002 * (mouth_height / max(W, H)), 0.002, 0.008)`.
   - **Confidence (`0.0..=1.0`):** Basiert auf Kontrast zwischen Zahn-$a$ und Lippen-$a$ sowie plausibler Fläche/Seitenverhältnis.

### 5.2 Stufe A — Vollautomatisches Zero-Click für alle Gesichter (M4, pures Rust `tract-onnx`)

- Cargo-Feature `face-detect` (Default aktiv für Desktop, Server & MCP; `Dockerfile` bleibt 100 % C++-frei).
- Zwei kompakte, permissiv lizenzierte (MIT/Apache-2.0) ONNX-Modelle, lokal als Assets gebündelt (~3–5 MB total, 100 % offline, in `THIRD-PARTY-NOTICES.txt` dokumentiert):
  1. **Gesichts-Detektor** (z. B. UltraFace-320, ~1,2 MB) findet alle Gesichter inkl. Gruppenfotos.
  2. **Facial-Landmark-Modell** (z. B. PFLD 68/98-pt, ~2–3 MB) liefert pro Gesicht die **innere Lippenkontur** und **beide Augenkonturen**.
- **Offener-Mund-Prüfung:** Verhältnis innere Mundhöhe / Mundbreite + Anteil heller, nicht-roter Pixel in der Mundöffnung — geschlossene Münder werden zuverlässig übersprungen.
- **Verfeinerung:** Jeder offene Mund übergibt seinen exakten Schwerpunkt + inneren Lippen-Prior an **Stufe B (`teeth_seed.rs`)**, der Zahnfleisch/Mundwinkel sauber abgrenzt.
- **Sclera-Referenz:** Aus den Augen-Landmarks wird $(L_{\text{sclera}}, b_{\text{sclera}})$ des jeweiligen Gesichts geschätzt und verbessert `floorB` sowie die empfohlene Helligkeits-Obergrenze.

---

## 6. Verträge: DTOs, Commands, Fehlercodes & MCP

### 6.1 Neue DTOs (`src-tauri/src/model.rs` ↔ `src/app/core/sidecar/sidecar.models.ts`)

```ts
export type MaskRole = 'teeth' | 'eyes' | 'sky' | 'custom';
export type MaskCombineMode = 'add' | 'subtract' | 'intersect';
export type MaskTarget = 'teeth';

export interface MaskSeedPoint {
  readonly x: number; // [0, 1]
  readonly y: number; // [0, 1]
}

export interface DetectMasksRequest {
  readonly scanId: string;
  readonly photoId: string;
  readonly target: MaskTarget;
  /** Optional: Ops vor der Zielposition, damit Koordinaten/Farben zur aktuellen Kette passen. */
  readonly opsBefore?: readonly EditOp[];
  /** M2: 1..N Klick-Seeds; M4: weggelassen => vollautomatische Gesichtserkennung. */
  readonly seeds?: readonly MaskSeedPoint[];
}

export interface DetectedMaskRegion {
  readonly id: string;
  readonly label: string;
  readonly confidence: number; // 0..1
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly shape: Record<string, unknown>; // fertiges polygon-Shape
  readonly range: Record<string, unknown>; // kalibrierte OklabRange
  readonly floorB: number;
}

export interface DetectMasksResponse {
  readonly method: 'seed' | 'autoFace';
  readonly regions: readonly DetectedMaskRegion[];
  /** Direkt einsatzfähige `masked`-Op (null, wenn keine Zähne erkannt wurden). */
  readonly suggestedOp: EditOp | null;
}
```

### 6.2 Neuer Fehlercode (`error.rs` & `fs-error.ts`)

| Code | HTTP | Bedeutung |
|---|---|---|
| `detection_unavailable` | 501 | Vollautomatische Gesichtserkennung ohne `seeds` aufgerufen, obwohl Feature `face-detect` nicht aktiv/verfügbar ist (in M2 vor M4 oder bei Minimal-Build). |

### 6.3 Neuer Command (`AppCore` + `commands.rs` + `server/src/api.rs`)

| Command | Parameter | Rückgabe | Desktop | Server (`PC_WRITABLE=false`) | Server (`PC_WRITABLE=true`) |
|---|---|---|---|---|---|
| `detect_portrait_masks` | `request: DetectMasksRequest` | `DetectMasksResponse` | ja | **ja** (Read-Only!) | ja |

*Hinweis:* `detect_portrait_masks` läuft `async` + `spawn_blocking` (`A4`) unter dem gemeinsamen Speicherbudget (`A17`) und schreibt niemals auf Platte.

### 6.4 MCP-Integration (`src-tauri/mcp/src/tools.rs`, `A59`, `A60`, `A69`)

- **Neues Read-Only-Tool (13. Tool, immer gelistet auch ohne `--writable`):**
  - `detect_portrait_masks`:
    - Parameter: `scanId` (required), `photoId` (required), `target` (`"teeth"`, required), `seeds` (optional Array `[{ x, y }]`, max. 16 Einträge).
    - Rückgabe: JSON mit `method`, `regions` (Bounds, Confidence) und `suggestedOp` (fertige `masked`-Op).
    - **Schon ab M2 nutzbar:** Ein Vision-Agent schaut das Portrait via `get_photo_preview(size: 1024)` an, schätzt den Mundpunkt `(x, y)` und ruft `detect_portrait_masks(..., seeds: [{ x, y }])` auf → der lokale Rust-Algo liefert die präzise Polygon-Maske + Oklab-Kalibrierung!
    - **Ab M4 vollautomatisch:** Ohne `seeds` findet `tract-onnx` alle lächelnden Gesichter im Bild direkt.
- **Bestehende Schreib-Tools (`--writable`):**
  - `update_edit_ops` und `create_variant` validieren und speichern `masked` und `neutralize` direkt über `parse_op`.
  - Typischer Agenten-Workflow: `create_variant` (oder `update_edit_ops`) → `detect_portrait_masks` → `update_edit_ops(append)` → `get_photo_preview(size: 1024)` zur visuellen Qualitätskontrolle → ggf. `update_edit_ops(update)` für Feintuning.
- **MCP-Resource `photocommander://schemas/sidecar-v1`:** Liefert automatisch das erweiterte Schema inkl. `masked` und `neutralize`.

---

## 7. Tastatur-Konzept & `Esc`-Kette (konfliktfrei zu `keymap.base.json`)

Geprüft gegen alle bestehenden Belegungen in `src/app/core/actions/keymap.base.json` (insbesondere keine Kollision mit `[`/`]` = Drehen, `b` = Seitenleiste, `0–9`/`x` = Tagging):

| Kontext | Taste | Aktion | Bedeutung |
|---|---|---|---|
| `viewer` | `m` | `editor.masks` | Masken-Sektion im Editor öffnen / fokussieren |
| `viewer` | `o` | `editor.maskOverlay` | Effektives Masken-Overlay (inkl. Oklab-Gate) umschalten |
| `viewer` | `Shift+o` | `editor.maskOverlayStyle` | Overlay-Farbe wechseln (Rot / Cyan / S/W-Alpha) |
| `viewer` | `,` | `editor.brushSmaller` | Pinselgröße verkleinern (wenn Pinsel aktiv) |
| `viewer` | `.` | `editor.brushLarger` | Pinselgröße vergrößern (wenn Pinsel aktiv) |
| Bühne (Pointer) | `Alt` halten | – | Temporär zwischen Pinsel `+` und Radierer `−` wechseln |
| Bühne (Wheel) | `Alt+Scroll` | – | Pinselgröße stufenlos anpassen |

**Erweiterte `Esc`-Kette (`src/app/features/shell/esc-step.ts`):**
`Dialog` → **`Masken-Werkzeugmodus beenden (`maskTool`)`** → `Zuschnitt abbrechen (`crop`)` → `Overlay-Panel` → `Zoom auf Einpassen` → `Vollbild` → `Großansicht schließen` → `Mehrfachauswahl aufheben` → `Filter leeren`.

---

## 8. Auswirkungen auf bestehende Dokumentation & Tests

- **`docs/schemas/sidecar-v1.schema.json`**: Erweiterung um `$defs.maskShape`, `$defs.oklabRange`, `$defs.maskedParams`, `$defs.neutralizeParams` (weiterhin `version: 1`, `additionalProperties: true`).
- **`docs/architecture.md`**: Ergänzung um `A63–A70` nach Abschluss der jeweiligen Meilensteine.
- **`docs/mcp.md` & `docs/mcp-de.md`**: Dokumentation des 13. MCP-Tools `detect_portrait_masks` und Beispiel-Workflow für nicht-destruktive Portrait-Retusche.
- **`tests/edit-vectors.json`**: Erweiterung um Golden-Vektoren für `neutralize` und `masked` (Polygon, Brush add/subtract, Radial, Linear, `OklabRange`, Kerzenlicht-Schutz, S/W, HDR `> 1.0`).
- **`THIRD-PARTY-NOTICES.txt`**: In M1–M3 keine neuen Abhängigkeiten; in M4 Aktualisierung per `pnpm notices` inkl. Lizenzen der gebündelten ONNX-Modelle.
