# Photo Commander als MCP-Server

[English](mcp.md) · **Deutsch**

`photo-commander-mcp` stellt deine Foto-Sammlung für KI-Agenten über das **Model Context Protocol (MCP,
Protokollversion `2025-03-26`)** bereit. Clients wie Claude Desktop, Antigravity oder Cursor können Ordner sichten,
Vorschauen visuell auswerten, EXIF-Daten und Aktionsketten lesen – und bei ausdrücklicher Freigabe Fotos taggen,
nicht-destruktive Entwicklungs-Varianten und Aktionsketten pflegen, Presets anwenden sowie fertige Bilder exportieren.

Das Binary entsteht als eigener Rust-Workspace-Crate (`src-tauri/mcp/`) direkt auf `pc_lib` mit
`default-features = false` – ohne Tauri, GTK oder WebKit. Alle Zugriffe laufen über denselben `AppCore`, `LinkGuard`,
`PhotoRegistry`, `sidecar_store`, `export_writer`, `presets` und dasselbe Speicherbudget wie in der Desktop-App und
im HTTP-Server ([`architecture.md`](architecture.md), `A59–A60`).

## Selbst bauen

Du brauchst Rust ab 1.95 (für das eigenständige MCP-Binary ist kein Node-/WebKit-Bau nötig).

```bash
pnpm mcp:build
# oder direkt mit Cargo:
cargo build --manifest-path src-tauri/Cargo.toml -p photo-commander-mcp --release
```

Das Ergebnis liegt unter `src-tauri/target/release/photo-commander-mcp` (unter Windows `.exe`).

Kurz prüfen:

```bash
src-tauri/target/release/photo-commander-mcp --version
src-tauri/target/release/photo-commander-mcp --help
```

## CLI-Parameter und Umgebungsvariablen

`photo-commander-mcp` arbeitet **Fail Closed**: Fehlen Foto-Wurzeln, sind Pfade relativ, enthalten sie `..`, ist ein
Boolescher Wert ungültig oder überschneiden sich Foto-Wurzeln und App-Ordner, bricht der Start sofort mit Exit-Code ≠ 0
und einer knappen Meldung auf `stderr` ab. CLI-Parameter haben Vorrang vor Umgebungsvariablen.

| CLI-Parameter | Umgebungsvariable | Standard | Bedeutung |
|---|---|---|---|
| `--roots <pfad1>[:<pfad2>]` | `PC_PHOTOS_ROOTS` | *(Pflicht)* | Ein oder mehrere absolute Foto-Wurzelordner, getrennt durch `:` (Windows: `;`) oder mehrfaches `--roots`. Keine relativen Pfade, kein `..` |
| `--config-dir <pfad>` | `PC_CONFIG_DIR` | App-Config-Ordner des Systems | Einstellungen und Presets (`presets/*.json`). Darf sich nicht mit `--roots` überschneiden (`A38`) |
| `--cache-dir <pfad>` | `PC_CACHE_DIR` | App-Cache-Ordner (oder `<config-dir>/cache` bei gesetztem `--config-dir`) | Scan-Listen, Thumbnails und Vorschauen. Darf sich nicht mit `--roots` überschneiden (`A38`) |
| `--writable` | `PC_WRITABLE` | `false` (**Read-Only**) | Schreib-Tools freischalten (`true`/`false`/`1`/`0` per Umgebungsvariable). Ohne `--writable` oder `PC_WRITABLE=true` sind alle 6 Schreib-Tools ausgeblendet und gesperrt |
| `--transport stdio` | – | `stdio` | Zeilengetrenntes JSON-RPC 2.0 über `stdin`/`stdout`; Logs ausschließlich auf `stderr` |
| `--http <ip:port>` | – | – | Optionaler Streamable-HTTP-Transport (`POST /mcp`, `application/json`) auf der angegebenen Adresse; prüft strikt `Host` (`localhost`/IP) und `Origin` |
| `-h`, `--help` | – | – | Hilfe ausgeben und beenden |
| `-V`, `--version` | – | – | Version ausgeben und beenden |

Standard-App-Ordner des Systems (werden ohne eigene Angabe mit der Desktop-App geteilt):

| System | Standard `--config-dir` | Standard `--cache-dir` |
|---|---|---|
| macOS | `~/Library/Application Support/io.github.krocon.photocommander` | `~/Library/Caches/io.github.krocon.photocommander` |
| Linux | `~/.config/io.github.krocon.photocommander` | `~/.cache/io.github.krocon.photocommander` |
| Windows | `%APPDATA%\io.github.krocon.photocommander` | `%LOCALAPPDATA%\io.github.krocon.photocommander\cache` |

## Optionale Integration im `photo-commander-server`

Der HTTP-/Docker-Server (`photo-commander-server`) bindet exakt dieselbe MCP-Logik ein und kann sie parallel zur
Weboberfläche unter `POST /mcp` bereitstellen:

| Variable | Standard | Bedeutung |
|---|---|---|
| `PC_MCP_ENABLED` | `false` | Aktiviert `POST /mcp` (`true`/`false`/`1`/`0`). Bei `false` antwortet `POST /mcp` mit `404` |

Wenn aktiviert, nutzt `/mcp` denselben `AppCore` und Cache des Servers und liegt vollständig hinter dem bestehenden
Schutz (`guard.rs`, siehe [`server-de.md`](server-de.md#zugang-und-sicherheit)):

- **`PC_PASSWORD`**: schützt `POST /mcp` per HTTP Basic Auth (außerhalb des eigenen Netzes nur über einen
  Reverse Proxy mit HTTPS verwenden).
- **`PC_ALLOWED_HOSTS`**: schützt vor DNS-Rebinding.
- **`Origin` / `Sec-Fetch-Site`**: blockiert fremde Webseiten.
- **`PC_WRITABLE`**: standardmäßig `false` – MCP bleibt streng schreibgeschützt, solange `PC_WRITABLE=true` nicht
  ausdrücklich gesetzt und `/photos` schreibbar (statt `:ro`) eingehängt ist.

## Sicherheitsmodell

Für `photo-commander-mcp` gelten exakt dieselben Garantien wie in der Desktop-App und im HTTP-Server:

- **Original-Schutz-Invariante (`A46`)**: Original-Fotodateien sind strikt unveränderlich – sie werden niemals geändert,
  umbenannt, gekürzt oder gelöscht. Jeder Lesezugriff öffnet Originale nur lesend über `PhotoFile::open` und `LinkGuard`
  (Ordner-Links werden nie verfolgt, Datei-Links nur, wenn das Ziel innerhalb von `--roots` liegt). Die statische
  Quelltextprüfung `write_guard.rs` deckt `src-tauri/mcp/src/` mit ab und stellt sicher, dass der MCP-Crate keinen
  einzigen direkten schreibenden `std::fs`-Aufruf enthält.
- **Standardmäßig Read-Only (`A47`, `A60`)**: Ohne `--writable` / `PC_WRITABLE=true` werden alle 6 schreibenden Tools
  sowohl **aus `tools/list` ausgeblendet** als auch bei einem Direktaufruf **serverseitig hart mit `isError: true` und
  Fehlercode `read_only` abgewiesen**. Alle Tools tragen MCP-Annotationen (`readOnlyHint`, `destructiveHint: false`,
  `idempotentHint`).
- **Sicheres Löschen von Varianten**: `delete_variant` entfernt ausschließlich nummerierte Varianten-Seitendateien
  (`<foto>.<nn>.json`, z. B. `.01.json`) und verweigert das Löschen von Originalen.
- **Sicherer Export**: `export_photos` schreibt nur in einen Unterordner innerhalb der erlaubten Wurzeln (Standard
  `jpg-out`), verweigert jedes Überschreiben einer Original-Fotodatei (`would_overwrite_original`), weist Symlinks und
  Pfad-Traversal ab, begrenzt Stapel auf **höchstens 500 Fotos pro Aufruf** und nutzt das gemeinsame Speicherbudget
  (`A17`).
- **Keine Überlappung (`A38`)**: `--config-dir` und `--cache-dir` dürfen niemals innerhalb von `--roots` liegen oder
  umgekehrt (auch nicht über Symlinks).
- **Keine Dateinamen im Log**: Meldungen und Fehler erscheinen ausschließlich auf `stderr` (niemals auf `stdout`) und
  enthalten weder Fotodateinamen noch Ordnernamen oder Stack-Traces.

## MCP-Tools (14)

Alle Tools definieren ein striktes JSON Schema (`inputSchema`) und liefern deterministische JSON-Ergebnisse sowohl in
`content` als auch in `structuredContent` (bei Vorschauen zusätzlich `ImageContent`).

### Lesende Tools (8 – immer verfügbar)

| Tool | Parameter | Beschreibung & Rückgabe |
|---|---|---|
| `list_roots` | *(keine)* | Listet erlaubte Foto-Wurzeln und den aktuellen Schreibmodus: `{ writable, roots: [{ path, name }] }` |
| `list_folders` | `path?: string` | Listet direkte Unterordner innerhalb der erlaubten Wurzeln inkl. bekannter Fotozahlen aus dem Scan-Cache |
| `list_photos` | `folder: string`, `recursive?: boolean`, `minRating?: 0..5`, `maxRating?: 0..5`, `colors?: ('red'\|'yellow'\|'green'\|'blue')[]`, `rejected?: 'all'\|'hide'\|'only'`, `format?: 'all'\|'jpeg'\|'raw'\|'other'`, `hasEdits?: boolean`, `variants?: 'all'\|'originalsOnly'\|'variantsOnly'`, `query?: string`, `limit?: 1..500` (Standard `100`), `offset?: number` | Scannt den Ordner über `AppCore` (nutzt Scan-Cache) und liefert `{ scanId, total, returned, offset, photos: [{ id, sourceId, variant, variantLabel, name, rel, format, size, modifiedMs, tags, opCount, editHash }] }` |
| `get_photo_info` | `scanId: string`, `photoId: string` | Liefert EXIF-Daten, Pixelmaße, Größe der eingebetteten Vorschau, aktuelle `tags`, alle Geschwister-Varianten desselben Originals sowie Anzahl & Liste der `ops` |
| `get_photo_preview` | `scanId: string`, `photoId: string`, `size?: 256\|512\|1024` (Standard `512`), `unedited?: boolean` (Standard `false`) | Rendert über `AppCore` (Disk-Cache + Speicherbudget) und liefert das JPEG als MCP `ImageContent` (`type: "image"`, `mimeType: "image/jpeg"`, Base64) samt kompaktem Metadaten-Textblock – ideal für Vision-LLMs |
| `get_edit_ops` | `scanId: string`, `photoId: string` | Liefert die vollständige `PhotoSidecar` (`ops`, `tags`, `editHash`, `label`) |
| `detect_portrait_masks` | `scanId: string`, `photoId: string`, `target: 'teeth' \| 'eyes' \| 'iris' \| 'glasses' \| 'catchlight' \| 'blemishes' \| 'skin' \| 'skinTone' \| 'underEyes' \| 'wrinkles' \| 'lips' \| 'dodgeBurn' \| 'faceContour' \| 'quickPortrait' \| 'beautySuite' \| 'subject' \| 'background' \| 'portraitBokeh'`, `seeds?: { x: number, y: number }[]` (max. `16`), `faceIndices?: number[]`, `intensity?: 0..100` (Standard `60`), `style?: 'natural' \| 'studio' \| 'editorial'` | Erkennt Portrait-Bereiche, Motiv-/Hintergrund-Matten und Retusche-Rezepte lokal (`A68`, `A69`, `A71–A77`, `A86`) und liefert `{ method: 'autoFace' \| 'seed', regions, suggestedOp, suggestedOps }`. Ohne `seeds` läuft die Offline-Gesichts-/Landmark-Erkennung oder Motiv-Segmentierung (`tract-onnx`) über alle oder gewählte (`faceIndices`) Gesichter mit Sklera- und Fitzpatrick-I–VI-Hautkalibrierung; mit `seeds` die reine Rust-Seed-Erkennung. Immer Read-Only – schreibt nie auf Platte |
| `analyze_portrait_quality` | `scanId: string`, `photoIds: string[]` (`1..200`) | Prüft streng schreibgeschützt Augen-Offenheit (EAR-Blinzelstatus: `open \| squinting \| closed`) und Laplacian-Augenschärfe (`0..100`) für bis zu 200 Fotos direkt über das FaceMesh (`A79`) mit In-Memory-LRU-Cache. Schreibt nie auf Platte |

### Schreibende Tools (6 – nur mit `--writable` / `PC_WRITABLE=true`)

Im Read-Only-Modus aus `tools/list` ausgeblendet und bei direktem Aufruf mit `read_only` abgelehnt.

| Tool | Parameter | Beschreibung & Rückgabe |
|---|---|---|
| `set_photo_tags` | `scanId: string`, `photoIds: string[]`, `rating?: 0..5`, `color?: 'red'\|'yellow'\|'green'\|'blue'\|null`, `rejected?: boolean` | Aktualisiert Tags in `.photo-commander.json` (sowie ggf. vorhandenen Seitendateien) und liefert die aktualisierten `ItemState[]` |
| `update_edit_ops` | `scanId: string`, `photoId: string`, `action` (siehe unten) | Ändert die geordnete Aktionskette (`append`, `update`, `delete`, `reorder`, `replaceAll`, `reset`), validiert, speichert atomar und liefert die aktualisierte `PhotoSidecar` inkl. neuem `editHash` |
| `create_variant` | `scanId: string`, `sourcePhotoId: string`, `fromPhotoId?: string`, `label?: string`, `ops?: EditOpTemplate[]` | Legt eine neue nummerierte Entwicklungs-Variante (`.01.json`, `.02.json`, …) an und liefert `{ entry, state }` |
| `delete_variant` | `scanId: string`, `photoId: string` | Löscht eine Varianten-Seitendatei (`.nn.json`). Originale werden niemals gelöscht |
| `batch_apply_ops` | `scanId: string`, `photoIds: string[]`, `ops?: EditOpTemplate[]`, `preset?: string`, `portraitProfile?: { target?: 'quickPortrait'\|'beautySuite', style?: 'natural'\|'studio'\|'editorial', intensity?: 0..100 }`, `headshotFraming?: { preset?: 'square1x1'\|'portrait4x5'\|'classic2x3'\|'passport', eyeLine?: 0.25..0.5, faceScale?: 0.18..0.55, straighten?: boolean, dryRun?: boolean }`, `seriesMatch?: { referencePhotoId: string, matchExposure?: boolean, matchWhiteBalance?: boolean, strength?: 0..100 }`, `mode?: 'append'\|'replaceTypes'\|'replaceAll'` (Standard `'replaceTypes'`) | Wendet Bearbeitungen, einen gespeicherten Preset-Slug, ein koordinatenfreies Smart-Porträt-Profil (`A78`), deterministisches Auto-Headshot-Framing (`A83`) oder Serien-Look-Abgleich (`A84`) atomar auf mehrere Fotos/Varianten an |
| `export_photos` | `scanId: string`, `photoIds: string[]` (max. `500`), `profile?: string` (Built-in `web-social`\|`print-original`\|`client-preview` oder eigener Slug), `format?: 'jpeg'\|'png'\|'webp'\|'tiff'` (Standard `'jpeg'`), `quality?: 60..100` (Standard `90`), `bitDepth?: 8\|16`, `maxSide?: 64..16384\|null`, `colorSpace?: 'srgb'\|'displayP3'\|'original'` (Standard `'srgb'`), `keepExif?: boolean` (Standard `true`), `outputSharpen?: 0..100`, `watermark?: { text: string, position?: 'bottomRight'\|'bottomLeft'\|'center'\|'tiled', opacity?: 5..100, scale?: 0.5..2.0 }`, `subfolder?: string` (Standard `"jpg-out"`), `conflict?: 'unique'\|'skip'\|'overwrite'` (Standard `'unique'`), `excludeRejected?: boolean` (Standard `true`) | Läuft synchron bis zum Abschluss des Batches (mit optionalem Export-Profil, Ausgabeschärfe und reinem Rust-Wasserzeichen, `A87`) und liefert `{ written, skipped, failed, outputs, durationMs }`. Verweigert jedes Überschreiben von Originalen (`would_overwrite_original`) |

#### Aktionen für `update_edit_ops`

- `{ "kind": "append", "op": "<opTyp>", "params": { ... }, "label": "..." }` – hängt einen neuen Schritt ans Ende der Kette an.
- `{ "kind": "update", "id": "<opId>", "params": { ... }, "enabled": true, "label": "..." }` – ändert Parameter, schaltet `enabled` um oder benennt einen Schritt um.
- `{ "kind": "delete", "id": "<opId>" }` – löscht einen beliebigen Schritt (auch mitten in der Kette); alle übrigen Schritte bleiben gültig.
- `{ "kind": "reorder", "orderedIds": ["op_02", "op_01", ...] }` – ändert die Reihenfolge bestehender Schritte.
- `{ "kind": "replaceAll", "ops": [ ... ] }` – ersetzt die gesamte Kette durch eine validierte `EditOp`-Liste.
- `{ "kind": "reset" }` – entfernt alle bekannten Bearbeitungsschritte (unbekannte Forward-Compat-Ops bleiben erhalten).

## MCP-Resources (3)

Abrufbar über `resources/list` und `resources/read`:

| URI | MIME-Typ | Inhalt |
|---|---|---|
| `photocommander://schemas/sidecar-v1` | `application/schema+json` | Eingebettetes JSON Schema (Draft 2020-12) für `<foto>.json` und `<foto>.<nn>.json` ([`schemas/sidecar-v1.schema.json`](schemas/sidecar-v1.schema.json)) |
| `photocommander://schemas/folder-index-v1` | `application/schema+json` | Eingebettetes JSON Schema für `.photo-commander.json` ([`schemas/folder-index-v1.schema.json`](schemas/folder-index-v1.schema.json)) |
| `photocommander://presets` | `application/json` | Aktuelle JSON-Liste der gespeicherten Presets aus `<config>/presets/` ([`schemas/preset-v1.schema.json`](schemas/preset-v1.schema.json)) |

## Client-Konfiguration

Ersetze `/absoluter/pfad/zu/photo-commander-mcp` und `/Users/du/Pictures` durch deine tatsächlichen absoluten Pfade.
Starte am besten zunächst ohne `--writable` (Read-Only) und schalte Schreibrechte erst hinzu, wenn der Agent Tags,
Seitendateien, Varianten oder Exporte anlegen soll.

### Claude Desktop

Eintrag in `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) bzw.
`%APPDATA%\Claude\claude_desktop_config.json` (Windows).

Read-Only (empfohlener Standard):

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absoluter/pfad/zu/photo-commander-mcp",
      "args": ["--roots", "/Users/du/Pictures"]
    }
  }
}
```

Schreibbar (Tagging, Varianten, Bearbeitungen und Exporte aktiv; Originale bleiben unveränderlich):

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absoluter/pfad/zu/photo-commander-mcp",
      "args": [
        "--roots",
        "/Users/du/Pictures:/Volumes/NAS/Fotos",
        "--writable"
      ]
    }
  }
}
```

### Antigravity

Eintrag in der Antigravity-MCP-Konfiguration (`~/.gemini/antigravity/mcp_config.json` bzw. in den MCP-Server-Einstellungen).

Read-Only:

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absoluter/pfad/zu/photo-commander-mcp",
      "args": ["--roots", "/Users/du/Pictures"]
    }
  }
}
```

Schreibbar:

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absoluter/pfad/zu/photo-commander-mcp",
      "args": ["--roots", "/Users/du/Pictures", "--writable"]
    }
  }
}
```

### Cursor

Eintrag in `.cursor/mcp.json` (Projekt) oder `~/.cursor/mcp.json` (global).

Read-Only:

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absoluter/pfad/zu/photo-commander-mcp",
      "args": ["--roots", "/Users/du/Pictures"]
    }
  }
}
```

Schreibbar (über Umgebungsvariablen statt CLI-Flags):

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absoluter/pfad/zu/photo-commander-mcp",
      "env": {
        "PC_PHOTOS_ROOTS": "/Users/du/Pictures",
        "PC_WRITABLE": "true"
      }
    }
  }
}
```

### Docker / Server (`POST /mcp`) und eigenständiges `--http`

#### Variante A: Im `photo-commander-server` (Docker)

Read-Only-Container mit aktiviertem MCP:

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -e PC_MCP_ENABLED=true \
  -e PC_PASSWORD="langes-zufaelliges-passwort" \
  -v /pfad/zu/fotos:/photos:ro \
  -v /pfad/zu/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Schreibbarer Container (Sidecars, Varianten und Exporte aktiv; Originale bleiben unveränderlich):

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -e PC_MCP_ENABLED=true \
  -e PC_WRITABLE=true \
  -e PC_PASSWORD="langes-zufaelliges-passwort" \
  -v /pfad/zu/fotos:/photos \
  -v /pfad/zu/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Einbindung in einem Streamable-HTTP-MCP-Client (z. B. Antigravity oder Cursor):

```json
{
  "mcpServers": {
    "photo-commander-nas": {
      "url": "http://127.0.0.1:8080/mcp",
      "headers": {
        "Authorization": "Basic <base64-von-benutzer:dein-passwort>"
      }
    }
  }
}
```

Für den Zugriff außerhalb des eigenen Netzes gehört ein Reverse Proxy mit HTTPS davor und die Domain in
`PC_ALLOWED_HOSTS` ([`server-de.md`](server-de.md#zugang-und-sicherheit)).

#### Variante B: Eigenständiges Binary mit `--http`

```bash
src-tauri/target/release/photo-commander-mcp \
  --roots "$HOME/Pictures" \
  --http 127.0.0.1:8081
# Für Schreibzugriff zusätzlich --writable angeben.
```

Der Endpunkt lautet dann `http://127.0.0.1:8081/mcp`.

## Praxisbeispiele (Prompts)

Sobald der Client verbunden ist (mit `--writable` für schreibende Abläufe), kannst du Photo Commander direkt per Prompt
steuern:

### 1. Unscharfe Aufnahmen visuell aussortieren

> „Scanne `/Users/du/Pictures/2025-Island` mit `list_photos`. Prüfe jedes Bild über `get_photo_preview` in 512 px (bei
> Zweifeln in 1024 px). Markiere offensichtlich verwackelte Aufnahmen, Fehlauslösungen oder geschlossene Augen per
> `set_photo_tags` als abgelehnt (`rejected: true`) und vergib für die 10 stärksten Landschaften 4 oder 5 Sterne. Fasse
> deine Auswahl kurz zusammen.“

### 2. Nicht-destruktive S/W-Variante in 16:9 anlegen

> „Nimm alle 5-Sterne-Porträts in `/Users/du/Pictures/2025-Portraets`. Lege für jedes Foto per `create_variant` eine
> neue Variante mit dem Label `S/W 16:9` an: Kontrast `+18`, warmer `monochrome`-Kanalmixer (`0.35`, `0.55`, `0.10`) und
> Zuschnitt im Verhältnis `16:9`. Lass die Basis-Seitendatei und die Originale unverändert.“

### 3. Eingriff mitten in der Aktionskette

> „Lies die Aktionskette von `DSC01510.ARW` (`variant: "01"`) mit `get_edit_ops`. Lösche den Schritt `contrast` mitten
> in der Kette per `update_edit_ops` (`kind: "delete"`), erhöhe `exposure` um `+0.3 EV` (`kind: "update"`) und zeige
> mir das aktualisierte Ergebnis über `get_photo_preview`.“

### 4. Alle 4+-Sterne-Fotos im Stapel exportieren

> „Liste alle Fotos in `/Users/du/Pictures/2025-Island` mit `minRating: 4` und `rejected: "hide"`. Exportiere sie über
> `export_photos` als sRGB-JPEGs (Qualität `90`, `maxSide: 2048`, `keepExif: true`, `excludeRejected: true`) in den
> Unterordner `jpg-out`.“

### 5. Nicht-destruktive Portrait-Zahnaufhellung

> „Lege für `WED_0412.ARW` per `create_variant` eine neue Variante `Portrait Retusche` an. Rufe `detect_portrait_masks`
> mit `target: "teeth"` auf (ohne `seeds` für die automatische Erkennung aller lächelnden Gesichter). Hänge die
> zurückgegebene `suggestedOp` per `update_edit_ops` an, prüfe das Ergebnis in `1024 px` mit `get_photo_preview` und
> justiere bei Bedarf `yellowReduce`, `lift` oder `warmthPreserve` für eine natürliche Lichtstimmung.“
