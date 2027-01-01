# Prompt 005 (M3): Nicht-destruktive Bild-Engine (Rust `f32`-Pipeline & Golden Vectors)

> **Meilenstein 3** aus [`002-lightroom-evolution.plan.md`](002-lightroom-evolution.plan.md).
> **Voraussetzung:** M1 (`003`) abgeschlossen (M2 empfohlen, damit `sidecar_path`/`editHash` für Varianten direkt mitgeführt werden).
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `docs/architecture.md` (`A15–A26`, `A42`)
> - `prompts/002-lightroom-evolution.design.md` (`A52–A55`, §3.2, §4, §5)
> - Bestandscode: `src-tauri/src/image/{decode,develop,render,cache,service,url,budget,testimg}.rs`, `src-tauri/src/{sidecar,sidecar_store,photo_registry,app,commands}.rs`, `src-tauri/server/src/{api,images}.rs`.

---

## 1. Ziel

Baue die deterministische, nicht-destruktive Bildverarbeitungs-Pipeline in Rust (`pc_lib::image::edit`), hebe `develop.rs` auf ein `f32`-Arbeitsbild mit Lichter-Reserve für echtes RAW-Entwickeln, integriere Sidecar-Rezepte nahtlos in `ImageService` (Thumbnails + Großansicht + Disk-Cache mit `editHash`) und stelle die Sidecar-Lese-/Schreib-Commands samt geteilter Golden-Testvektoren (`tests/edit-vectors.json`) bereit.

**Nicht in diesem Meilenstein:**
- Editor-UI, WebGL2-Live-Vorschau und Aktionskette im Frontend → M4 (`006`).
- Export-Dialog, Multi-Entwickeln & Batch-Export → M5 (`007`).

---

## 2. Anforderungen im Detail

### 2.1 Typisiertes Operations-Modell & Validierung (`src-tauri/src/image/edit/ops.rs`)

1. **Alle 16 Operationen aus Design §4** als stark typisierte Rust-Strukturen (mit Serde-Serialisierung exakt passend zu `docs/schemas/sidecar-v1.schema.json`):
   - `WhiteBalance { temperature: f32, tint: f32 }` (`-100..=100`)
   - `Exposure { ev: f32 }` (`-5.0..=5.0`)
   - `Brightness { value: f32 }` (`-100..=100`)
   - `Contrast { value: f32 }` (`-100..=100`)
   - `Highlights { value: f32 }` (`-100..=100`)
   - `Shadows { value: f32 }` (`-100..=100`)
   - `Whites { value: f32 }` (`-100..=100`)
   - `Blacks { value: f32 }` (`-100..=100`)
   - `Curves { master: Option<Vec<[f32; 2]>>, red: Option<Vec<[f32; 2]>>, green: Option<Vec<[f32; 2]>>, blue: Option<Vec<[f32; 2]>> }` (2..=16 Punkte, `0.0..=1.0`, streng monoton steigend in `x`)
   - `Saturation { value: f32 }` (`-100..=100`)
   - `Vibrance { value: f32 }` (`-100..=100`)
   - `Monochrome { red: f32, green: f32, blue: f32 }` (Default `0.30, 0.59, 0.11`, endliche Zahlen, Summe > 0 wird intern normiert)
   - `Rotate { degrees: u16 }` (`90 | 180 | 270`)
   - `Flip { horizontal: bool, vertical: bool }`
   - `Crop { x: f32, y: f32, width: f32, height: f32, angle: f32, aspect: Option<String> }` (`x, y ∈ [0, 1]`, `width, height ∈ [0.01, 1]`, `angle ∈ [-45, 45]`)
   - `Sharpen { amount: f32, radius: f32 }` (`amount ∈ [0, 100]`, `radius ∈ [0.5, 3.0]`)
   - **`Unknown` (Forward Compatibility, `A50`):** Unbekannte `op`-Namen in der JSON-Datei verursachen **keinen** Fehler, bleiben beim Laden/Speichern 1:1 erhalten und werden beim Rendern übersprungen.
2. **Validierung & Kanonisierung:**
   - Jede aktive Op wird vor dem Speichern streng auf endliche Werte (`is_finite()`) und gültige Wertebereiche geprüft → sonst `FsErrorCode::InvalidSidecar`.
   - `edit_hash(ops: &[RawEditOp]) -> Option<String>`: berechnet SHA-256 (erste 12 Hex-Zeichen) über alle **aktiven** (`enabled == true`), bekannten Ops in exakter Reihenfolge. Deaktivierte Ops oder leere Listen ergeben `None` (so kostet eine rein deaktivierte Kette null Cache-Einträge!).

### 2.2 Linear-`f32`-Arbeitsbild & RAW-Umbau (`A53`)

1. **`WorkingImage`** in `src-tauri/src/image/edit/mod.rs`:
   - `width: u32`, `height: u32`, `data: Vec<[f32; 3]>` (lineares RGB, darf bei RAW > 1.0 für Lichter-Reserve enthalten!), `icc: Option<Vec<u8>>`, `was_gray: bool`.
   - Konvertierung `Picture (u8) <-> WorkingImage (f32)` mit exakter sRGB-EOTF / OETF (`srgb_to_linear`, `linear_to_srgb`), sodass ein Roundtrip ohne aktive Ops **pixelidentisch** (Abweichung 0) ist!
2. **Erweiterung von `src-tauri/src/image/develop.rs` (`A42` + `A53`):**
   - Bestehende Funktion `develop(...) -> Result<Picture, FsError>` bleibt als schneller Pfad für unbearbeitete RAWs erhalten (kein Rückschritt!).
   - Neue Funktion `develop_linear(bytes: Vec<u8>, look: &Picture, side: u32) -> Result<WorkingImage, FsError>`:
     - Demosaict wie `develop()`, wendet Weißabgleich + gefittete Kamera-Farbmatrix + Basiskurve im `f32`-Raum an, **ohne** helle Werte vorzeitig auf 8-Bit zu beschneiden (Werte > 1.0 aus dem linearen Sensor-Headroom bleiben weich erhalten, damit `exposure: -1.5` und `highlights: -80` echte Zeichnung aus überbelichteten RAW-Lichtern zurückholen!).
     - Behält Orientierung (`turn`) und `icc` exakt wie `develop()`.

### 2.3 Deterministische Ausführungs-Engine (`src-tauri/src/image/edit/`)

Modulare Aufteilung, reines Rust, kein `unsafe`, Multi-Threading analog `develop.rs` (`std::thread::scope` ab z. B. ≥ 512 000 Pixeln):
- **`color.rs`**: `whiteBalance`, `exposure`, `brightness`, `contrast`, `highlights`, `shadows`, `whites`, `blacks`, `saturation`, `vibrance`, `monochrome` exakt nach den Formeln in `002-lightroom-evolution.design.md` §4.
  - Optimierung: Aufeinanderfolgende punktweise Farb-/Ton-Ops können in einer einzelnen Schleife je Pixelstreifen (oder zusammengesetzter Pixel-Pipeline ohne Zwischen-Allokation des gesamten Bildes!) laufen → halbiert RAM-Bedarf und verdoppelt Cache-Lokalität!
- **`curves.rs`**: Monotone kubische Hermite-Interpolation nach **Fritsch-Carlson** (`build_lut(points) -> [f32; 1024]` mit linearer Interpolation zwischen Stützstellen). Garantiert kein Überschwingen (Overshoot), streng in `[0, 1]`. Erst `master`, dann `red`/`green`/`blue`.
- **`geometry.rs`**:
  - `rotate` (90/180/270° exakt), `flip` (H/V).
  - `crop`: Drehung um Bildmitte um `angle` (Bilinear für Thumbnails ≤ 1024 px, Catmull-Rom für große Bilder/Export; außerhalb liegende Ecken sauber geclampt oder automatischer Inscribe-Hinweis im UI), danach Zuschnitt auf `[x, y, width, height]` (immer geclampt auf `>= 1 × 1` px).
- **`sharpen.rs`**: Separabler Gauß-Blur auf Luminanz + Unsharp Mask (`amount`, `radius`). Radius skaliert proportional zur Bildgröße (Referenz z. B. lange Seite 2000 px, geclampt auf sinnvolle Untergrenze), damit Thumbnails und 61-MP-Exporte denselben visuellen Schärfeeindruck liefern!
- **Strikt in Array-Reihenfolge (`A52`):**
  - `apply_ops(img: WorkingImage, ops: &[EditOp], quality: RenderQuality) -> WorkingImage`.
  - Das Entfernen einer beliebigen Op (erste, mittlere, letzte – auch `rotate` vor `crop` oder `curves` zwischen `exposure` und `contrast`) liefert stets ein deterministisches, valides Ergebnis ohne Fehler.

### 2.4 Geteilte Golden-Testvektoren (`tests/edit-vectors.json`, `A54`)

Erstelle eine kompakte, deterministische JSON-Datei `tests/edit-vectors.json` im Repo-Wurzelverzeichnis mit:
- Synthetischem Mini-Testbild (z. B. 8×8 Pixel mit Graukeil, gesättigten Primärfarben, Hautton-Pixel, Schwarz/Weiß-Ecken, 0..255 RGB).
- Mindestens 12 repräsentativen Einzel- und Kombinations-Ketten (jede Op mindestens einmal + eine kombinierte Kette + dieselbe Kette mit gelöschter mittlerer Op).
- Erwarteten Ausgabe-RGB-Werten (berechnet durch die Rust-Referenz-Pipeline).
- Rust-Unit-Test verifiziert jeden Vektor exakt (Abweichung 0); in M4 prüft das Frontend (WebGL2/TS) exakt dieselbe Datei mit Toleranz ≤ 1/255!

### 2.5 Integration in `ImageService`, `cache.rs`, `url.rs` & Commands (`A55`)

1. **`image/url.rs`:**
   - Erlaubt neben `<scan>.<photo>.<size>` und `<size>s` neu das Suffix `u` (`unedited: bool`, z. B. `<scan>.<photo>.1600u` und `2560u` nur für `ImageKind::Photo`) für die unbearbeitete Editor-Ausgangstextur!
   - `parse()`-Tests entsprechend erweitern (`1600su` o. ä. ungültig).
2. **`image/cache.rs` & `image/service.rs`:**
   - `PhotoSource` enthält optional `edit_hash: Option<String>` und `sidecar_path: Option<PathBuf>`.
   - Wenn `edit_hash.is_some()` und `!unedited`:
     - Cache-Schlüssel schließt `edit_hash` ein (`cache::key_edited(path, meta, step, edit_hash)`).
     - `serve_original` wird übersprungen (Original-Bytes dürfen nicht ungefiltert rausgehen, wenn aktive Ops vorliegen!).
     - Bei RAW mit aktiven Ops: für Großansicht (`photo`, auch `sharp` & `0`) wird `develop_linear` + `apply_ops` verwendet; für kleine Thumbnails (`256`/`512`) reicht aus Performancegründen die eingebettete Vorschau + `apply_ops` (mit `develop_linear` optional für `1024` / Export – dokumentiert und messbar schnell!).
     - Budget (`A17`): `WorkingImage` (`w * h * 12` Bytes) wird sauber im `Budget` reserviert!
   - Wenn `edit_hash.is_none()` oder `unedited`: bestehender Pfad bleibt 100 % unverändert (null Performance-Regression!).
3. **Neue Commands (`AppCore`, `commands.rs`, `lib.rs`, `server/src/api.rs`):**
   - `get_sidecar(scanId, photoId) -> PhotoSidecar` (lesend, auch bei `PC_WRITABLE=false`).
   - `save_sidecar(scanId, photoId, ops: EditOp[], label?: Option<String>) -> PhotoSidecar`:
     - Prüft `self.writable` (`403 read_only`).
     - Validiert alle `ops`, berechnet neuen `editHash`, schreibt atomar (spiegelt aktuelle `tags` aus `.photo-commander.json` mit).
     - Räumt leere Basis-Seitendatei auf (`A61`), wenn `ops.is_empty()` und `variant.is_none()`.
     - Aktualisiert `editHash` in `PhotoRegistry` sofort, damit die nächste Bild-URL mit `?v=<mtime>-<size>-<editHash>` direkt das neue Bild rendert!
4. **Frontend-Fassade vorbereiten (`core/sidecar/`):**
   - `SidecarApi` + `FakeSidecarApi` + DTOs um `getSidecar` und `saveSidecar` erweitern.
   - `ImagesApi` / `tile-source.ts` / `viewer-images.ts` hängen `editHash` an den Cache-Buster `?v=<mtime>-<size>[-<editHash>]` an, sodass bereits ohne Editor-UI handeditierte `*.json`-Seitendateien sofort im Raster und in der Großansicht sichtbar werden!

---

## 3. Pflicht-Tests & Akzeptanzkriterien

1. **Rust:**
   - `image/edit/` Unit-Tests: jede der 16 Ops einzeln (Identitäts-Parameter = 0 Abweichung, Extremwerte ohne NaN/Inf/Panic), Fritsch-Carlson-Monotonie, Löschen einer Op mitten in einer 6-Schritt-Kette, `rotate` vor `crop` löschen, unbekannte Op bleibt erhalten.
   - `tests/edit-vectors.json` komplett grün gegen Rust-Engine.
   - `develop_linear` Test auf synthetischem Sensor-DNG (`testimg::sensor_dng`): Lichter-Recovery > 1.0 nachweisbar wirksam!
   - `image/service.rs`: Thumbnail & Preview mit Sidecar werden entwickelt und getrennt vom Original gecacht; `?v=...-<editHash>` und `1600u` funktionieren; Originaldatei bleibt bit-identisch.
   - `app.rs` & `server/src/api.rs`: `get_sidecar` funktioniert auch bei `PC_WRITABLE=false`, `save_sidecar` liefert 403 bei `PC_WRITABLE=false` und 200 bei `PC_WRITABLE=true`; leere Basis-Sidecar wird aufgeräumt (`A61`).
2. **Frontend:**
   - `sidecar-api` / `images-api` Specs für `editHash` in URLs und `unedited` (`u`) URL-Bau.
3. **Abschluss-Gate:** `pnpm check` grün (inkl. Release-Tauglichkeit & `rust:server`); Conventional Commit (z. B. `feat(edit-engine): non-destructive linear-f32 pipeline, golden vectors and sidecar API`). Kein `git push`.
