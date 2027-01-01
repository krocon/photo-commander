# Design 002: Ausbau zum Lightroom-Ersatz (Tagging, Varianten, Entwicklung, Export, MCP)

> **Status:** Entwurf nach Abstimmung mit Marc am 01.01.2027 · **Basis:** Photo Commander `v1.2.0` (`main`)
> **Vorläufer:** [`001-mvp.design.md`](001-mvp.design.md) (`E1–E20`) und [`docs/architecture.md`](../docs/architecture.md) (`A1–A45`).
> **Umsetzungsplan & Meilenstein-Prompts:** [`002-lightroom-evolution.plan.md`](002-lightroom-evolution.plan.md) sowie `003`–`008`.

---

## 1. Ziel & Leitprinzipien

Photo Commander wächst vom rein lesenden Foto-Betrachter zu einem schnellen, klaren **Lightroom-Ersatz ohne Katalog-Datenbank**:
Ordner bleiben Ordner, Originale bleiben zu 100 % unverändert, alle Bewertungen und Bildbearbeitungen liegen in **menschenlesbaren, offenen JSON-Seitendateien** direkt bei den Fotos.

**Vier Leitprinzipien:**
1. **Originale sind heilig:** Keine Original-Fotodatei wird jemals überschrieben, umbenannt, gekürzt oder gelöscht.
2. **Performance am NAS:** Ein Ordner mit 2 000 Fotos öffnet mit einem einzigen zusätzlichen Dateizugriff (`.photo-commander.json`); Schieberegler im Editor laufen mit 60 fps ohne Server-Roundtrip.
3. **Einfachheit & Transparenz:** Jede Seitendatei ist ein kompaktes, plausibles, versioniertes JSON mit offiziellem JSON Schema (Draft 2020-12), von Hand lesbar, diffbar und kopierbar.
4. **Ein Kern, drei Hüllen:** `pc_lib::app::AppCore` bedient Desktop (Tauri), Server/Docker (axum) und künftig auch den MCP-Server (`photo-commander-mcp`) mit identischen Regeln und Sicherheitsgrenzen.

**Fehlschlag, auch wenn es technisch läuft:**
- Eine Originaldatei ändert ihre Bytes, Größe oder `mtime` (oder wird beim Export überschrieben).
- Das Öffnen eines großen NAS-Ordners liest hunderte unnötige Einzel-JSONs.
- Das Löschen einer Aktion mitten in der Aktionskette zerstört nachfolgende Schritte oder erzeugt ungültige Parameter.
- Vorschau im Editor und exportiertes JPEG/TIFF weichen sichtbar voneinander ab.
- Ein Server im Standardbetrieb (`PC_WRITABLE=false`) schreibt unter `/photos`.

**Bewusst nicht in diesem Ausbau (Einfachheit):**
- Keine freien Schlagwörter / Keyword-Hierarchien (Fokus auf Sterne `0–5`, Farben Rot/Gelb/Grün/Blau, Flag „zum Löschen“).
- Kein Löschen / Papierkorb für Originale („zum Löschen“ ist eine reine Markierung zum Filtern & Ausschließen beim Export).
- Kein XMP-Sidecar-Import/-Sync (offener Standard sind versionierte JSON-Schemas plus sauberes Übernehmen von EXIF/ICC beim Export).
- Keine lokalen Masken/Pinsel, kein KI-Entrauschen, keine Objektiv-Datenbank, keine Videos.

---

## 2. Architektur- und Design-Entscheidungen (`A46–A62`, `E21–E34`)

### Architektur (`A46–A62`, Erweiterung von `docs/architecture.md`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A46 | **Original-Schutz-Invariante ersetzt „strikt lesend“**: `read_only.rs` wird zu `write_guard.rs`. Schreibzugriffe innerhalb von Foto-Wurzeln sind statisch auf genau zwei geprüfte Module begrenzt: `sidecar_store.rs` (nur `.photo-commander.json` und `*.<foto>.json` / `*.<foto>.<nn>.json`) und `export_writer.rs` (nur Zielordner, niemals eine bestehende Original-Fotodatei). Originale werden weiterhin ausschließlich über `PhotoFile::open` lesend geöffnet | maximale Sicherheit für wertvolle Fotos bei gleichzeitiger Non-Destructive-Bearbeitung |
| A47 | **Server standardmäßig Read-Only (`PC_WRITABLE=false`)**: Im Server-/Container-Betrieb sind alle Schreibkommandos (Tagging, Sidecars, Varianten, Ordner-Export) standardmäßig gesperrt (`FsErrorCode::ReadOnly`, HTTP 403). Bestehende Sidecars und Tags werden immer gelesen und gerendert; der Browser-Download entwickelter Bilder funktioniert zustandslos auch im Read-Only-Modus. Mit `PC_WRITABLE=true` werden Schreibkommandos freigeschaltet. `Capabilities` in `load_library` teilt dem Frontend den Modus mit | 100 % abwärtskompatibel für NAS/Unraid-Read-Only-Mounts und sichere Familienfreigabe |
| A48 | **Hybride Sidecar-Ablage**: Pro Ordner liegt eine Datei `.photo-commander.json` mit allen Tags (und Varianten-Metadaten) des Ordners für 1-Read-Performance am NAS. Einzel-Seitendateien (`DSC01510.ARW.json`) entstehen erst bei Bildbearbeitung; Varianten liegen als eigene Dateien (`DSC01510.ARW.01.json`, `DSC01510.ARW.02.json`, …) daneben. Existiert eine Einzel-Seitendatei, spiegelt sie den `tags`-Block mit UTC-`updatedAt`. Bei Abweichung gewinnt der neuere Zeitstempel | schnell beim Ordner-Öffnen, kein Dateimüll für rein getaggte Ordner, und beim Kopieren eines bearbeiteten Fotos + JSON bleiben Tags erhalten |
| A49 | **Stabile Varianten-IDs ohne Pfad in URLs**: Basis-Foto behält `photo_id(path)` (16 Hex). Variante `nn` erhält `variant_id(path, nn) = SHA-256(path + "\0" + nn)[..16]` (ebenfalls 16 Hex). `PhotoEntry` trägt `sourceId`, `variant: string \| null`, `variantLabel?: string`, `editHash?: string`. Bild-URLs behalten `<scanId>.<itemId>.<size>[s]?v=<mtime>-<size>-<editHash>` | URL-Parser, `PhotoRegistry`, Cache-Invalidierung (`immutable`) und GuiExpert-Objektidentität (`A30`) bleiben intakt |
| A50 | **Offene, versionierte JSON-Schemas (Draft 2020-12)** unter `docs/schemas/{folder-index,sidecar,preset}-v1.schema.json`. Unbekannte zukünftige Felder und unbekannte `EditOp`-Typen bleiben beim Lesen/Schreiben erhalten (Forward Compatibility) und werden beim Rendern übersprungen | langlebige, tool-unabhängige, menschenlesbare Dateien |
| A51 | **Atomare, entprellte Schreibvorgänge mit Ordner-Lock**: Alle Sidecar- und Index-Schreibvorgänge laufen über `fs_atomic::write_atomic` (Temp-Datei im selben Ordner + `rename`, geprüft gegen `LinkGuard` und ohne Symlink-Verfolgung). Pro Ordner serialisiert ein Mutex konkurrierende Schreibvorgänge; schnelles Tagging wird im Frontend/Core kurz entprellt (150 ms) | keine korrupten JSONs bei Absturz, Stromausfall oder parallelen Browser-Tabs |
| A52 | **Geordnete, granulare Aktionskette (`ops: EditOp[]`)**: Jede Bildänderung ist ein eigener Eintrag mit stabiler `id`, `op`-Typ, `enabled`-Flag und lesbaren `params`. Die Engine führt alle aktiven Ops strikt in Array-Reihenfolge aus. Jede Aktion – auch mitten in der Kette – kann gelöscht, deaktiviert, bearbeitet oder verschoben werden | echte nicht-destruktive Aktionskette statt starrem Teil-Rollback; ideal für Multi-Entwickeln und MCP |
| A53 | **Linear-`f32`-Entwicklungspipeline in Rust (`image/edit/`)**: `develop.rs` (A42) trennt das Demosaicing + Kamera-Farbanpassung vom 8-Bit-Export, sodass Bearbeitungen auf einem `f32`-Arbeitsbild mit Lichter-Reserve (> 1,0) laufen. Nicht-RAW-Bilder werden für die Bearbeitung ebenfalls nach `f32` gehoben | echter RAW-Dynamikumfang für Belichtung, Lichter, Tiefen und Weißabgleich |
| A54 | **60-fps-Live-Vorschau im Frontend (WebGL2 + Canvas2D-Fallback)**: Der Editor lädt einmalig das unbearbeitete Arbeitsbild (`1600s`/`2560s` über Suffix `u` = unedited) in eine WebGL2-Textur und berechnet die gesamte Aktionskette in einem Fragment-Shader lokal im Browser. Eine gemeinsame JSON-Testvektor-Suite (`tests/edit-vectors.json`) garantiert mathematische Übereinstimmung zwischen Rust und GLSL/TS (Toleranz ≤ 1/255) | verzögerungsfreies Bearbeiten auch über WLAN/NAS; kein doppeltes Raten bei der Bildmathematik |
| A55 | **Entwickelte Thumbnails & Vorschauen im bestehenden Disk-Cache**: `ImageService` nimmt optional eine `EditRecipe` + `editHash` entgegen. Der Cache-Schlüssel enthält den `editHash` (`cache::key_edited`). Besteht mindestens eine aktive Op, wird `serve_original` umgangen und durch die Rust-Pipeline gerendert. Ohne aktive Ops bleibt der schnelle Original-/Vorschau-Pfad zu 100 % unverändert | null Overhead für unbearbeitete Fotos; konsistente Vorschauen in Raster, Filmstreifen und Großansicht |
| A56 | **Export-Pipeline mit Speicherbudget & Abbruch (`export_hub.rs`)**: Einzel- und Batch-Exporte laufen in einem eigenen Export-Pool unter dem gemeinsamen Speicherbudget (`A17`), liefern Fortschritt über den bestehenden Event-Strom (`Channel` / SSE) mit `AbortSignal`-Abbruch (`A5`) und nutzen bei RAW immer die volle Sensorauflösung | 61-MP-Stapel-Exporte sprengen weder Desktop- noch NAS-RAM und bleiben jederzeit abbrechbar |
| A57 | **EXIF- und ICC-Erhalt beim Export**: Exportierte JPEG/TIFF/PNG/WebP behalten auf Wunsch das ICC-Profil (oder konvertieren sauber nach sRGB / Display P3 via `craft-cms`) sowie Kamera-EXIF mit normalisierter Orientierung `1` (weil die Pixel bereits gedreht/beschnitten sind, `A20`) | korrekte Farben auf jedem Gerät, Aufnahmedaten bleiben erhalten, nie doppelt gedrehte Exporte |
| A58 | **Presets als JSON-Dateien im App-Konfigurationsordner** (`<config>/presets/<slug>.json`): Nutzen exakt dasselbe `EditOp[]`-Format wie Seitendateien und sind Teil von Export/Import | einfach austauschbar, wiederverwendbar beim Multi-Entwickeln |
| A59 | **Eigener MCP-Server-Crate (`src-tauri/mcp/` → `photo-commander-mcp`)**: Nutzt `pc_lib` direkt ohne `desktop`-Feature (kein Tauri/WebKit). Spricht MCP JSON-RPC 2.0 über `stdio` (Standard für lokale KI-Clients) sowie optional `--http <addr>` (Streamable HTTP). Im `photo-commander-server` optional unter `/mcp` per `PC_MCP_ENABLED=true` zuschaltbar (hinter bestehendem `guard.rs`) | ein Kern für alle Schnittstellen; lokale KI-Agenten (Claude Desktop, Antigravity, Cursor) können Fotos direkt sichten, taggen, entwickeln und exportieren |
| A60 | **MCP-Sicherheit (Fail Closed)**: `photo-commander-mcp` startet ohne `--roots`/`PC_PHOTOS_ROOTS` nicht und ist standardmäßig `--read-only`. Schreib-Tools (`set_photo_tags`, `update_edit_ops`, `create_variant`, `delete_variant`, `batch_apply_ops`, `export_photos`) sind erst mit `--writable` aktiv. Alle Pfade laufen durch `LinkGuard`; Originale sind niemals antastbar | sicherer Einsatz autonomer KI-Agenten auf privaten Fotosammlungen |
| A61 | **Leere Dateien aufräumen**: Werden alle Tags eines unbearbeiteten Fotos auf Default zurückgesetzt (`rating: 0, color: null, rejected: false`), entfällt sein Eintrag in `.photo-commander.json` (eine leere `.photo-commander.json` wird gelöscht). Werden alle Ops einer Basis-Seitendatei `Bild.ARW.json` gelöscht, wird diese entfernt (Tags bleiben in `.photo-commander.json`). Varianten-Dateien (`Bild.ARW.01.json`) bleiben erhalten, bis sie explizit gelöscht werden | Ordner bleiben sauber; versehentliches Taggen hinterlässt keinen Müll |
| A62 | **Scan-Integration ohne extra Syscalls**: `scan::walk` sammelt im bestehenden `read_dir` pro Verzeichnis neben Fotos direkt `.photo-commander.json` und passende `*.json`-Sidecars ein. Sidecar-Inhalte werden nur gelesen, wenn sie neu sind oder sich `(size, modified_ms)` gegenüber dem Scan-Cache geändert hat | Kalt-Scan von 2 000 unedited/getaggten Fotos auf NAS: genau 1 JSON-Read pro Ordner |

### Design-Entscheidungen (`E21–E34`, Erweiterung von `001-mvp.design.md`)

| Nr. | Frage | Entscheidung |
|---|---|---|
| E21 | **Tastaturkonflikt Ziffern (`E2` vs. Lightroom)** | `0–5` vergeben Sterne (`0` entfernt Bewertung), `6–9` schalten Farben um (`6` Rot, `7` Gelb, `8` Grün, `9` Blau – nochmaliges Drücken entfernt Farbe), `X` schaltet „zum Löschen“ um. **Ablösung von E2:** Direktes Tippen von Ziffern im Raster öffnet nicht mehr die Suche – die Suche startet konsistent über `/` oder `Mod+F`. Im Viewer wechselt `1:1`-Zoom über `Z` (wie bisher schon Zweitbelegung) und Einpassen über `Mod+0` (oder Doppelklick/Klick); `0–9` und `X` taggen auch in der Großansicht! |
| E22 | **Auto-Advance nach Tagging** | Optionaler Schalter in den Einstellungen (`tagging.autoAdvance`, Standard **aus**; per `Shift+0..9` / `Shift+X` einmalig direkt weiterblättern wie in Lightroom) |
| E23 | **Farb-Labels** | Genau vier Farben: `red`, `yellow`, `green`, `blue` (plus `null` = keine Farbe). Konsistente WCAG-kontrastreiche Tokens in beiden Themes (`dark` und `light`) |
| E24 | **Varianten-Dateinamen** | Numerische zweistellige Suffixe beginnend bei `01`: `DSC01510.ARW.01.json`, `DSC01510.ARW.02.json`, …, `99`, `100`. Menschenlesbarer Name optional im JSON-Feld `label` (z. B. `"S/W 16:9"`) – verhindert Sonderzeichen- und Umbenennungsprobleme im Dateisystem |
| E25 | **Varianten in der Übersicht (Grid)** | Standardmäßig erscheinen Varianten als **eigene Kacheln direkt hinter ihrem Original** mit kompaktem Varianten-Badge (`01` oder Kurz-Label). Über einen Schalter (`grid.stackVariants`, Taste `V`) lassen sie sich pro Original zu einer Stapel-Kachel mit Zähler (`+2`) zusammenklappen und gezielt aufklappen |
| E26 | **Mehrfachauswahl im Raster** | `Click` wählt einzelnes Element (setzt Cursor), `Mod+Click` schaltet Element zur Auswahl hinzu/weg, `Shift+Click` wählt Bereich vom Anker bis zum Ziel, `Mod+A` wählt alle sichtbaren Fotos (keine Ordner-Kacheln), `Esc` hebt Auswahl auf (vor Filter-Clear in der `Esc`-Kette!). Tagging, Batch-Entwicklung und Export wirken auf die Auswahl, falls ≥ 2 gewählt, sonst auf das Cursor-Foto |
| E27 | **Filterleiste für Tags** | Kompakte Filter-Chips neben dem bestehenden Format-Filter: Mindest-Sterne (`≥ 1★` … `5★`, oder `Unbewertet`), Farb-Punkte (mehrfach wählbar), Lösch-Status (`Alle` / `Ohne Abgelehnte` / `Nur Abgelehnte`), sowie `Nur Bearbeitete`. Alle Filter gelten wie bisher bis zum Ordnerwechsel und werden durch `Esc` / „Filter leeren“ gemeinsam zurückgesetzt |
| E28 | **Editor-Integration in die Großansicht** | Kein separates Fenster: Der Editor öffnet sich in der Großansicht per `E` (oder Knopf „Bearbeiten“ in der Leiste) im rechten Dock-Panel (wo sonst der Inspector liegt; Tab-Umschaltung `Info | Bearbeiten | Aktionen`). So bleiben Bühne, Filmstreifen, Zoom, Pan und Histogramm nahtlos nutzbar |
| E29 | **Regler-UX vs. Aktionskette** | Das Ziehen eines Reglers aktualisiert die letzte passende Aktion in der Kette (bzw. legt sie neu an, wenn noch nicht vorhanden oder ein anderer Schritt dahinter liegt). Im Tab/Abschnitt „Aktionskette“ kann der Nutzer jede beliebige Aktion mittendrin **löschen**, **deaktivieren** (Auge-Icon), **verschieben** (↑/↓ oder Drag) oder einen neuen Schritt desselben Typs bewusst **hinzufügen**. `Mod+Z` / `Mod+Shift+Z` macht jede Kettenänderung (auch Löschen mittendrin!) rückgängig |
| E30 | **Vorher/Nachher-Vergleich** | Taste `\` (Zweitbelegung `Shift+V` für deutsche Tastatur, wie `A33`/§6) schaltet in der Großansicht sofort zwischen bearbeiteter Ansicht und Original um; `Shift+\` schaltet eine geteilte Vorher/Nachher-Ansicht mit verschiebbarem Trenner um |
| E31 | **Zuschnitt & Begradigen auf der Bühne** | `C` im Editor aktiviert das interaktive Zuschnitt-Overlay direkt auf dem Foto (Seitenverhältnisse: Frei, Original, 1:1, 3:2, 4:3, 16:9, 5:4; Drittel-Regel-Raster; Begradigen-Regler `-45°..+45°`; `Enter` übernimmt, `Esc` bricht ab). Die gespeicherten Koordinaten sind normalisiert (`0..1`), sodass vorherige Farb-Ops gefahrlos gelöscht werden können |
| E32 | **Multi-Entwickeln (zwei Säulen)** | 1) **Einstellungen kopieren/übertragen & Presets:** Kopieren ausgewählter Ops (`Mod+Alt+C`), Einfügen auf 1 oder N markierte Bilder (`Mod+Alt+V`) mit Auswahl-Dialog (Anhängen vs. Typ ersetzen; Zuschnitt standardmäßig abgewählt), plus eigene Presets anwenden. 2) **Batch-Export (`Mod+E`):** N ausgewählte (oder alle gefilterten) Bilder in einem Durchgang nach JPEG/PNG/WebP/TIFF entwickeln |
| E33 | **Export-Ziele & Original-Schutz** | Standard-Unterordner auf Desktop ist konfigurierbar (Vorgabe `jpg-out` im aktuellen Ordner, oder freier Zielordner per nativem Dialog). Export prüft hart gegen alle Foto-Dateien im Zielordner: eine Originaldatei kann **niemals** überschrieben werden (`would_overwrite_original`). Im Server-Modus ohne `PC_WRITABLE` exportiert der Browser als Einzel-Download oder ZIP-Stream |
| E34 | **Dateiname Ordner-Index** | `.photo-commander.json` (mit führendem Punkt): im Finder/Explorer unaufdringlich, vom bestehenden Hidden-Filter (`A10`) für Foto-Dateien bereits ausgeschlossen, für Menschen und Skripte dennoch direkt im Ordner lesbar |

---

## 3. Offene Dateiformate & JSON-Schemas (`A48`, `A50`)

Alle JSON-Dateien werden **pretty-printed** (2 Leerzeichen Einrückung, UTF-8, abschließender Zeilenumbruch `\n`, deterministische Schlüsselreihenfolge) geschrieben, damit sie für Menschen angenehm lesbar und sauber mit `git diff` vergleichbar sind.

### 3.1 Ordner-Tag-Index: `.photo-commander.json`

Liegt optional in jedem Foto-Ordner, in dem mindestens ein Bild getaggt oder mit Varianten versehen ist.

```json
{
  "$schema": "https://krocon.de/schemas/photo-commander/folder-index-v1.json",
  "format": "photo-commander-folder",
  "version": 1,
  "items": {
    "DSC01510.ARW": {
      "rating": 5,
      "color": "green",
      "rejected": false,
      "updatedAt": "2027-01-01T11:20:00Z"
    },
    "DSC01510.ARW.01.json": {
      "rating": 4,
      "color": "blue",
      "rejected": false,
      "label": "S/W 16:9",
      "updatedAt": "2027-01-01T11:25:00Z"
    }
  }
}
```

- **Schlüssel in `items`**: Exakter Dateiname im selben Ordner:
  - Basis-Foto: `<fotoDateiname>` (z. B. `"DSC01510.ARW"`)
  - Variante: `<sidecarDateiname>` (z. B. `"DSC01510.ARW.01.json"`)
- **Werte**:
  - `rating`: Ganzzahl `0..5` (Standard `0`, weggelassen wenn `0` oder explizit `0` – kanonisch: nur nicht-default Felder oder immer alle drei? **Entscheidung für Lesbarkeit:** `rating` nur wenn `> 0`, `color` nur wenn gesetzt, `rejected` nur wenn `true`, `updatedAt` immer gesetzt → maximal kompakt und sofort erfassbar!).
  - `color`: `"red" | "yellow" | "green" | "blue"` (optional).
  - `rejected`: `boolean` (optional, Default `false`).
  - `label`: `string` (nur für Varianten, optional, max. 80 Zeichen).
  - `updatedAt`: ISO-8601 UTC-Zeitstempel (`YYYY-MM-DDTHH:MM:SS.sssZ`).

### 3.2 Foto-/Varianten-Seitendatei: `DSC01510.ARW.json` / `DSC01510.ARW.01.json`

Entsteht für das Basis-Foto erst, wenn mindestens eine Bildbearbeitung existiert; für Varianten sofort beim Anlegen.

```json
{
  "$schema": "https://krocon.de/schemas/photo-commander/sidecar-v1.json",
  "format": "photo-commander-sidecar",
  "version": 1,
  "source": "DSC01510.ARW",
  "variant": "01",
  "label": "S/W 16:9",
  "tags": {
    "rating": 4,
    "color": "blue",
    "rejected": false,
    "updatedAt": "2027-01-01T11:25:00Z"
  },
  "ops": [
    {
      "id": "op_01",
      "op": "whiteBalance",
      "enabled": true,
      "params": { "temperature": 12, "tint": -3 }
    },
    {
      "id": "op_02",
      "op": "exposure",
      "enabled": true,
      "params": { "ev": 0.45 }
    },
    {
      "id": "op_03",
      "op": "contrast",
      "enabled": true,
      "params": { "value": 18 }
    },
    {
      "id": "op_04",
      "op": "curves",
      "enabled": true,
      "params": {
        "master": [[0.0, 0.0], [0.25, 0.21], [0.75, 0.79], [1.0, 1.0]]
      }
    },
    {
      "id": "op_05",
      "op": "monochrome",
      "enabled": true,
      "params": { "red": 0.30, "green": 0.59, "blue": 0.11 }
    },
    {
      "id": "op_06",
      "op": "crop",
      "enabled": true,
      "params": {
        "x": 0.0,
        "y": 0.125,
        "width": 1.0,
        "height": 0.75,
        "angle": -1.2,
        "aspect": "16:9"
      }
    }
  ],
  "updatedAt": "2027-01-01T11:28:14Z"
}
```

**Abgleich-Regel (Hybrid-Sync, `A48`):**
- Beim Lesen eines Ordners werden `.photo-commander.json` und vorhandene Seitendateien verglichen:
  - Existiert ein `tags`-Block in beiden Dateien, gewinnt der Eintrag mit dem **neueren `updatedAt`** (bei Gleichstand der Ordner-Index).
  - Wurde ein Foto + seine `.json` allein in einen anderen Ordner kopiert (kein Eintrag im Ordner-Index), werden die `tags` aus der `.json` sofort übernommen.
- Beim Schreiben eines Tags:
  - Immer `.photo-commander.json` aktualisieren (neues `updatedAt`).
  - Falls für dieses Element bereits eine Seitendatei (`.json` oder `.nn.json`) existiert, deren `tags`-Block mit demselben `updatedAt` mitaktualisieren.
- **Berechnung von `editHash`:** SHA-256 (erste 12 Hex-Zeichen) über die kanonisch serialisierte Liste der **aktiven** (`enabled: true`) bekannten `ops`. Ist die Liste leer, ist `editHash = None`.

### 3.3 Preset-Datei: `<config>/presets/<slug>.json`

```json
{
  "$schema": "https://krocon.de/schemas/photo-commander/preset-v1.json",
  "format": "photo-commander-preset",
  "version": 1,
  "name": "Warmes Schwarzweiß",
  "ops": [
    { "op": "contrast", "params": { "value": 20 } },
    { "op": "monochrome", "params": { "red": 0.35, "green": 0.55, "blue": 0.10 } }
  ],
  "updatedAt": "2027-01-01T12:00:00Z"
}
```

---

## 4. Katalog & Mathematik der Bild-Operationen (`A52–A54`)

Alle Operationen arbeiten im Arbeitsraum **lineares `f32`-RGB** (mit sRGB-Transferfunktion $f_{\text{srgb}}$ dort, wo Tonwert-/Kurven-Operationen perzeptuell intuitiver sind). Die Reihenfolge im `ops`-Array bestimmt exakt die Ausführungsreihenfolge.

| `op` | Parameter (Bereich & Einheit) | Mathematische Definition (identisch in Rust & WebGL2) |
|---|---|---|
| `whiteBalance` | `temperature`: `-100..100` (0), `tint`: `-100..100` (0) | Skalierung im linearen RGB: $r' = r \cdot 2^{0.006 \cdot T + 0.002 \cdot M}$, $g' = g \cdot 2^{-0.004 \cdot M}$, $b' = b \cdot 2^{-0.006 \cdot T + 0.002 \cdot M}$, normiert auf konstante Luminanz |
| `exposure` | `ev`: `-5.0..+5.0` (0.0, Blendenstufen) | Linear: $c' = c \cdot 2^{\text{ev}}$ |
| `brightness` | `value`: `-100..100` (0) | Perzeptuell (sRGB-Raum): sanfte Mitten-Anhebung $v' = \text{clamp}(v + 0.25 \cdot (b/100) \cdot (1 - (2v-1)^2) + 0.15 \cdot (b/100))$ |
| `contrast` | `value`: `-100..100` (0) | Perzeptuell (sRGB-Raum) um Mittelpunkt 0,5: Faktor $k = \tan(\frac{\pi}{4}(1 + 0.85 \cdot \frac{\text{val}}{100}))$, $v' = \text{clamp}((v - 0.5) \cdot k + 0.5)$ |
| `highlights` | `value`: `-100..100` (0) | Weiche Gewichtung auf helle Luminanz $w = \text{smoothstep}(0.45, 1.0, Y)$ (inkl. linearer Headroom > 1,0 bei RAW!): $c' = c \cdot 2^{w \cdot 0.015 \cdot h}$ |
| `shadows` | `value`: `-100..100` (0) | Weiche Gewichtung auf dunkle Luminanz $w = 1 - \text{smoothstep}(0.0, 0.55, Y)$: $c' = c \cdot 2^{w \cdot 0.015 \cdot s}$ |
| `whites` | `value`: `-100..100` (0) | Weißpunkt-Skalierung im oberen Bereich $w = \text{smoothstep}(0.65, 1.0, Y)$ |
| `blacks` | `value`: `-100..100` (0) | Schwarzpunkt-Verschiebung im unteren Bereich $w = 1 - \text{smoothstep}(0.0, 0.35, Y)$ |
| `curves` | `master?`, `red?`, `green?`, `blue?`: je Array aus `[x, y]` (`0..1`, min. 2, max. 16 Punkte, streng monoton in `x`) | **Monotone kubische Hermite-Interpolation (Fritsch-Carlson)** im sRGB-Raum (`0..1`), vorgerechnet in 1024-Einträge-LUT pro Kanal (kein Überschwingen!). Erst `master`, dann Kanalkurve |
| `saturation` | `value`: `-100..100` (0) | Rec.709-Luminanz $Y = 0.2126 R + 0.7152 G + 0.0722 B$; $c' = \text{mix}(Y, c, 1 + \text{val}/100)$ |
| `vibrance` | `value`: `-100..100` (0) | Wie Sättigung, aber gewichtet mit $(1 - \text{sat}(c))$ und reduzierter Wirkung auf Hauttöne (geringere Verstärkung bei dominantem Rot-Gelb) |
| `monochrome` | `red`, `green`, `blue` (Summe normiert, Default `0.30, 0.59, 0.11`) | Kanalmixer im sRGB-Raum: $Y = r_w R + g_w G + b_w B$, alle drei Kanäle auf $\text{clamp}(Y, 0, 1)$ |
| `rotate` | `degrees`: `90 \| 180 \| 270` (exakte 90°-Schritte) | Verlustfreie Pixel-Rotation |
| `flip` | `horizontal`: `bool`, `vertical`: `bool` | Horizontale / vertikale Spiegelung |
| `crop` | `x, y, width, height` (`0..1`, `width, height ≥ 0.01`), `angle` (`-45..+45` Grad, Default `0`), `aspect?` (`"free" \| "original" \| "1:1" \| "3:2" \| "4:3" \| "16:9" \| "5:4"`) | Zuerst Drehung um Bildmittelpunkt um `angle` (Bilinear/Catmull-Rom-Resampling), dann Zuschnitt auf normiertes Rechteck `[x, y, width, height]` (immer geclampt auf mindestens `1 × 1` px) |
| `sharpen` | `amount`: `0..100` (0), `radius`: `0.5..3.0` (1.0 px) | Unsharp Mask auf Luminanz (separabler Gauß-Blur mit Radius relativ zur Arbeitsauflösung, skaliert bei Export konsistent) |

**Verhalten beim Löschen mittendrin:**
- Löscht man z. B. `op_03 (contrast)` aus `[whiteBalance, exposure, contrast, curves, monochrome, crop]`, bleibt eine vollständig gültige Kette `[whiteBalance, exposure, curves, monochrome, crop]`.
- Löscht man `rotate(90)` vor einem `crop`, bleiben die normierten `crop`-Koordinaten in `[0..1]` immer gültig und führen niemals zu Abstürzen oder Out-of-Bounds.

---

## 5. Verträge: DTOs, Fehlercodes, Commands & Bild-URLs

### 5.1 Erweiterte & neue DTOs (`src-tauri/src/model.rs` ↔ `src/app/core/**.models.ts`)

```ts
export type ColorLabel = 'red' | 'yellow' | 'green' | 'blue';

export interface PhotoTags {
  rating: 0 | 1 | 2 | 3 | 4 | 5;
  color: ColorLabel | null;
  rejected: boolean;
  updatedAt?: string;
}

export interface Capabilities {
  writable: boolean;              // Desktop: true; Server: PC_WRITABLE
  canPick: boolean;               // nativer Ordnerdialog vorhanden
  canExportToFolder: boolean;     // Desktop: true; Server: PC_WRITABLE
}

// Erweiterung von LibraryState:
export interface LibraryState {
  roots: FolderRef[];
  recent: { id: string; name: string; display: string }[];
  canPick: boolean;
  capabilities: Capabilities;
}

// Erweiterung von PhotoEntry (Objektidentität A30 beachten: Tags/Edit-Meta liegen daneben in Maps oder werden per Diff aktualisiert!):
export interface PhotoEntry {
  id: string;                     // 16 Hex: Basis oder Variante (A49)
  sourceId: string;               // 16 Hex: immer Basis-Foto
  variant: string | null;         // null = Basis, "01", "02", ... = Variante
  variantLabel?: string;
  name: string;
  rel: string;
  ext: string;
  format: PhotoFormat;
  size: number;
  modifiedMs: number | null;
  editHash?: string;              // 12 Hex wenn aktive Ops existieren
}

// Tags & Edit-Status im Scan-Event und als eigene Map im PhotosStore (hält PhotoEntry-Identität stabil!):
export interface ItemState {
  id: string;
  tags: PhotoTags;
  editHash?: string;
  opCount: number;
  variantLabel?: string;
}

export interface EditOp {
  id: string;
  op: string;                     // z. B. "exposure", "curves", "crop", ... (unbekannte bleiben erhalten)
  enabled: boolean;
  label?: string;
  params: Record<string, unknown>;
}

export interface PhotoSidecar {
  source: string;
  variant: string | null;
  label: string | null;
  tags: PhotoTags;
  ops: EditOp[];
  editHash: string | null;
  updatedAt: string | null;
}

export interface EditPreset {
  slug: string;
  name: string;
  ops: Omit<EditOp, 'id'>[];
  updatedAt: string;
}

export type ExportFormat = 'jpeg' | 'png' | 'webp' | 'tiff';
export type ExportColorSpace = 'srgb' | 'displayP3' | 'original';
export type ConflictPolicy = 'unique' | 'skip' | 'overwrite';

export interface ExportRequest {
  scanId: string;
  photoIds: string[];
  format: ExportFormat;
  quality: number;                // 60..100 (JPEG/WebP)
  bitDepth?: 8 | 16;              // PNG/TIFF
  maxSide: number | null;         // null = Originalgröße
  colorSpace: ExportColorSpace;
  keepExif: boolean;
  destination:
    | { kind: 'subfolder'; name: string }          // z. B. "jpg-out"
    | { kind: 'folder'; path: string }             // Desktop-Dialog
    | { kind: 'download' };                        // Browser-Download (Einzeldatei / ZIP)
  conflict: ConflictPolicy;
  nameTemplate?: string;          // Standard "{stem}{variantSuffix}"
}

export type ExportEvent =
  | { kind: 'started'; total: number }
  | { kind: 'fileDone'; id: string; outputName: string; done: number; total: number }
  | { kind: 'fileSkipped'; id: string; reason: string; done: number; total: number }
  | { kind: 'fileFailed'; id: string; error: FsError; done: number; total: number }
  | { kind: 'done'; written: number; skipped: number; failed: number; durationMs: number; downloadToken?: string }
  | { kind: 'cancelled'; written: number };
```

### 5.2 Neue Fehlercodes (`FsErrorCode` in `error.rs` & `fs-error.ts`)

| Code | HTTP | Bedeutung |
|---|---|---|
| `read_only` | 403 | Schreibbefehl im Read-Only-Modus (`PC_WRITABLE=false`) aufgerufen |
| `invalid_sidecar` | 422 | Ungültige oder beschädigte Sidecar-/Op-Struktur |
| `would_overwrite_original` | 409 | Export würde eine existierende Original-Fotodatei überschreiben |
| `variant_exists` / `unknown_variant` | 409 / 404 | Varianten-Konflikt oder unbekannte Variante |

### 5.3 Neue Commands (`AppCore` + `commands.rs` + `server/src/api.rs`)

| Command | Parameter | Rückgabe | Desktop | Server (`PC_WRITABLE=false`) | Server (`PC_WRITABLE=true`) |
|---|---|---|---|---|---|
| `set_tags` | `scanId`, `photoIds: string[]`, `patch: Partial<PhotoTags>` | `ItemState[]` | ja | 403 `read_only` | ja |
| `get_sidecar` | `scanId`, `photoId` | `PhotoSidecar` | ja | ja (lesend) | ja |
| `save_sidecar` | `scanId`, `photoId`, `ops: EditOp[]`, `label?: string \| null` | `PhotoSidecar` | ja | 403 `read_only` | ja |
| `batch_apply_ops` | `scanId`, `photoIds: string[]`, `ops: Omit<EditOp, 'id'>[]`, `mode: 'append' \| 'replaceTypes' \| 'replaceAll'` | `ItemState[]` | ja | 403 `read_only` | ja |
| `create_variant` | `scanId`, `sourcePhotoId`, `fromPhotoId?: string`, `label?: string` | `{ entry: PhotoEntry; state: ItemState }` | ja | 403 `read_only` | ja |
| `rename_variant` | `scanId`, `photoId`, `label: string \| null` | `ItemState` | ja | 403 `read_only` | ja |
| `delete_variant` | `scanId`, `photoId` | `void` | ja | 403 `read_only` | ja |
| `list_presets` | – | `EditPreset[]` | ja | ja | ja |
| `save_preset` | `name`, `ops` | `EditPreset` | ja | 403 `read_only` | ja |
| `delete_preset` | `slug` | `void` | ja | 403 `read_only` | ja |
| `pick_export_folder` | `defaultPath?: string` | `string \| null` | ja | – | – |
| `export_photos` | `request: ExportRequest`, `onEvent: ExportEvent` | `ExportStarted` | ja | nur `destination: 'download'` | ja |

### 5.4 Bild-URLs (Erweiterung von `A15` & `image/url.rs`)

- Bestehend: `<scanId>.<itemId>.<size>[s]?v=<mtime>-<size>-<editHash>`
  - Liefert automatisch die **entwickelte** Version (inkl. aktiver `ops`), wenn `editHash` vorhanden ist.
- Neu für Editor-Live-Vorschau & Vorher/Nachher:
  - Suffix `u` (unedited): `<scanId>.<itemId>.<1600|2560>u?v=<mtime>-<size>`
  - Liefert das unbearbeitete, ggf. RAW-entwickelte Arbeitsbild (aus dem regulären Preview-Cache) für die WebGL2-Textur!
- Neu für Browser-Batch-Download im Server:
  - `GET /export/<downloadToken>` (einmaliger Token, TTL 5 min, gestreamte Einzeldatei oder unkomprimiertes/Store-ZIP, max. 4 gleichzeitig).

---

## 6. Tastatur-Konzept (Lightroom-Workflow, `E21`, `E26`, `E28–E32`)

| Bereich | Taste | Aktion | Anmerkung |
|---|---|---|---|
| **Tagging** (`grid`, `viewer`) | `0` | Sterne entfernen (0) | ersetzt alte `viewer.fit` auf `0` (`Mod+0` bleibt) |
| | `1`–`5` | 1–5 Sterne setzen | ersetzt alte `viewer.toggleActual` auf `1` (`Z` bleibt!) |
| | `6` / `7` / `8` / `9` | Farbe Rot / Gelb / Grün / Blau umschalten | nochmaliges Drücken entfernt Farbe |
| | `X` | „Zum Löschen“ umschalten | wie Lightroom Reject |
| | `Shift+0..9`, `Shift+X` | Tag setzen & sofort nächstes Foto | schnelles Durchsichten |
| **Auswahl & Varianten** (`grid`) | `Mod+A` | Alle sichtbaren Fotos auswählen | |
| | `Mod+D` | Auswahl aufheben | auch per `Esc` |
| | `V` | Varianten stapeln / einzeln zeigen | `grid.stackVariants` |
| | `Mod+Shift+N` | Neue Entwicklung (Variante) anlegen | im Kontextmenü & Palette |
| **Suche** (`global`) | `/` oder `Mod+F` | Suchfeld fokussieren | ersetzt Ziffern-Direktsuche (`E2`) |
| **Editor** (`viewer`) | `E` | Editor-Panel ein-/ausblenden | |
| | `C` | Zuschnitt-Modus aktivieren | im Editor |
| | `\` / `Shift+V` | Vorher/Nachher umschalten | `Shift+V` für DE-Tastatur |
| | `Mod+Z` / `Mod+Shift+Z` | Aktionskette Undo / Redo | |
| | `Mod+Alt+C` / `Mod+Alt+V` | Bearbeitungen kopieren / einfügen | Kollision mit `Mod+Shift+C` (`copyPath`) vermieden |
| **Export** (`global`) | `Mod+E` | Exportieren (Entwickeln)… | wirkt auf Auswahl oder Cursor-Foto |

**Erweiterte `Esc`-Kette (`esc-step.ts`):**
`Dialog` → `Zuschnitt-Modus abbrechen` → `Zoom auf Einpassen` → `Vollbild` → `Großansicht schließen` → `Mehrfachauswahl aufheben` → `Filter leeren`.

---

## 7. MCP-Schnittstelle (`photo-commander-mcp`, `A59–A60`)

### 7.1 Warum MCP hier echten Mehrwert liefert

1. **KI-gestützte Sichtung & Kuration:** Ein Vision-Agent ruft `list_photos` + `get_photo_preview(size: 512)` auf, erkennt unscharfe/verwackelte Bilder oder geschlossene Augen und markiert sie mit `set_photo_tags(rejected: true)` oder bewertet Highlights mit `rating: 4..5`.
2. **Reproduzierbare KI-Entwicklung:** Weil die Aktionskette menschenlesbares JSON ist, kann ein Agent gezielt eine **Variante** (`.01.json`) anlegen („Erstelle für die 5-Sterne-Porträts eine warme S/W-Variante“), ohne die Hauptentwicklung anzufassen – und Marc sieht das Ergebnis sofort in Photo Commander und kann einzelne Schritte prüfen oder löschen!
3. **Automatisierte Batch-Entwicklung:** „Exportiere alle 4+-Sterne-Fotos aus `20240504 Abitreffen/100MSDCF` ohne Abgelehnte als 2048px-JPEG nach `jpg-out`“.

### 7.2 Architektur & Start-Parameter

- Neuer Workspace-Crate: `src-tauri/mcp/` (Binary `photo-commander-mcp`), nutzt `pc_lib` mit `default-features = false`.
- CLI-Flags & Umgebungsvariablen:
  - `--roots <pfad1>[:<pfad2>]` / `PC_PHOTOS_ROOTS` (Pflicht)
  - `--config-dir <pfad>` / `PC_CONFIG_DIR` (Standard: App-Config-Ordner)
  - `--cache-dir <pfad>` / `PC_CACHE_DIR` (Standard: App-Cache-Ordner)
  - `--writable` / `PC_WRITABLE=true` (Standard: **aus** = Read-Only!)
  - `--transport stdio` (Standard) oder `--http 127.0.0.1:8081` (Streamable HTTP)

### 7.3 MCP-Tools & Resources

| Tool | Schreibrecht? | Beschreibung |
|---|---|---|
| `list_roots` | nein | Listet erlaubte Foto-Wurzeln und den Schreibmodus (`writable`) |
| `list_folders` | nein | Unterordner eines Pfads innerhalb der Wurzeln |
| `list_photos` | nein | Scannt Ordner (flach/rekursiv) mit Filtern (`minRating`, `maxRating`, `colors`, `rejected`, `format`, `hasEdits`, `query`, `limit`, `offset`) |
| `get_photo_info` | nein | EXIF, Maße, aktuelle Tags, Variantenliste, Anzahl aktiver Ops |
| `get_photo_preview` | nein | Liefert verkleinertes JPEG (`256`, `512`, `1024`, entwickelt oder `unedited: true`) als MCP `ImageContent` |
| `get_edit_ops` | nein | Liefert die vollständige JSON-Aktionskette (`PhotoSidecar`) |
| `set_photo_tags` | **ja** | Setzt Sterne/Farbe/Abgelehnt für 1 oder N Fotos/Varianten |
| `update_edit_ops` | **ja** | Fügt Op an, ändert Op per `id`, schaltet `enabled` um, löscht Op per `id` mittendrin, sortiert um oder ersetzt Kette (streng validiert) |
| `create_variant` | **ja** | Legt neue Seitendatei `.01.json` / `.02.json` mit optionalem Label & Ops an |
| `delete_variant` | **ja** | Löscht eine Varianten-Seitendatei `.nn.json` (niemals das Original!) |
| `batch_apply_ops` | **ja** | Wendet Ops oder ein benanntes Preset auf N Fotos an |
| `export_photos` | **ja** | Entwickelt 1 oder N Fotos in einen Ziel-Unterordner innerhalb der erlaubten Wurzeln (Originale geschützt) |

**MCP Resources:**
- `photocommander://schemas/sidecar-v1` → vollständiges JSON Schema der Sidecar-Datei
- `photocommander://schemas/folder-index-v1` → vollständiges JSON Schema von `.photo-commander.json`
- `photocommander://presets` → Liste aller gespeicherten Presets

---

## 8. Auswirkungen auf bestehende Dokumentation & Einstellungen

- **`CLAUDE.md` & `docs/architecture.md`**: Regel „Nie unter einem Foto-Ordner schreiben“ wird ab Meilenstein 1 auf die neue Regel `A46` („Originale strikt unveränderlich; Schreiben im Foto-Ordner ausschließlich über `sidecar_store` und `export_writer`, im Server nur mit `PC_WRITABLE=true`“) aktualisiert.
- **`src-tauri/src/settings-schema.json`** (neue Einträge):
  - `grid.stackVariants` (`bool`, default `false`, `device`)
  - `grid.tagBadges` (`bool`, default `true`, `device`)
  - `tagging.autoAdvance` (`bool`, default `false`, `device`)
  - `editor.defaultExportFormat` (`enum: jpeg|png|webp|tiff`, default `jpeg`, `device`)
  - `editor.defaultExportQuality` (`int: 60..100`, default `90`, `device`)
  - `editor.defaultExportSubfolder` (`string`, maxLength `120`, default `"jpg-out"`, `device`)
- **Docker / Unraid (`docker/unraid-template.xml`, `docs/server*.md`)**: Optionale Variable `PC_WRITABLE` (Standard `false`) und Hinweis auf Read-Only- vs. Read-Write-Mount für `/photos`.
