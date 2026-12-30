# Architektur – Photo Commander

> **Stand:** Entwurf vom 30.12.2026, noch nicht freigegeben und noch nicht umgesetzt. Verträge, UI und Testplan des MVP:
> [`prompts/001-mvp.design.md`](../prompts/001-mvp.design.md).
> Vorbilder (gleicher Autor, MIT): `comic-commander-tauri` (**CC**) und `files-and-folders-tauri` (**FnF**).

Photo Commander zeigt Fotos direkt aus dem Dateisystem: als Raster und in einer Großansicht, ohne Import, ohne Katalog
und ohne Bearbeitung. Die Foto-Ordner werden nur gelesen.

## Überblick

```text
 Desktop-App (Feature `desktop`)                       Server (Crate photo-commander-server, ohne Tauri/WebKit)
 WebView ── invoke / Channel ───▶ commands.rs ─┐   ┌─ api.rs    ◀── POST /api/<command> (+ Ereignisstrom) ── Browser
 <img pcthumb:// pcphoto://> ───▶ URI-Schemata ┤   ├─ images.rs ◀── GET /thumb/… /photo/… /download/…
                                               ▼   ▼     guard.rs: Host · Herkunft · Passwort · CSP
                                       app.rs  AppCore
        ┌───────────────┬───────────────┬──────┴────────┬────────────────┬─────────────────┐
     library         folders          scan          photo_registry     image/           settings
  Startordner,    list_folders,   Walk, Hub,        Ids → Pfade      Decoder, RAW,     Schema, Datei
  zuletzt         LinkGuard       Cache, Diff                        EXIF, Pools, Cache
```

```text
 Angular 22 (zoneless, Signals, OnPush) – ein Build für beide Hüllen
 features/  shell · library (Baum, Verlauf) · photos (Store) · grid · viewer · inspector · menus · settings
 core/      *Api-Fassaden · actions · i18n · settings · theme · errors
 core/backend/   einzige Stelle mit invoke()/Channel (call.ts) und fetch() (http.ts); HOST = 'desktop' | 'web'
```

Ablage außerhalb der Foto-Ordner:

| Inhalt | Desktop (macOS) | Container |
|---|---|---|
| Einstellungen, Startordner, `keymap.json` | `~/Library/Application Support/io.github.krocon.photocommander` | `/config` |
| Scan-Listen, Thumbnails, skalierte Großbilder | `~/Library/Caches/io.github.krocon.photocommander` | `/config/cache/{scans,thumbs,previews}` |

## Entscheidungen

### Grundgerüst

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A1 | Tauri 2, Angular 22 (zoneless, Signals, Standalone, OnPush), Rust 2024; Aufbau wie CC | erprobt; Code und Tests übernehmbar |
| A2 | **Ein Kern, zwei Hüllen**: Abläufe nur in `app.rs` (`AppCore`) und reinen Modulen; `commands.rs` und `server/src/api.rs` übersetzen nur | beide Hüllen verhalten sich gleich und sind ohne Fenster testbar (CC A57) |
| A3 | Default-Feature `desktop` für `tauri`, `tauri-plugin-dialog`, `tauri-build`, `open`; der Server nutzt `pc_lib` mit `default-features = false` | kein WebKit/GTK im Container (CC A58) |
| A4 | Commands sind `async fn` + `spawn_blocking`, geprüft durch `commands::command_rules` | synchrone Commands blockieren den Main-Thread (CC A3) |
| A5 | Transport wie CC A60: gleiche Command-Namen und Argumente über `invoke` und `POST /api/<command>`; Ereignisse über `Channel` bzw. `text/event-stream`. Neu: jeder Strom lässt sich mit `AbortSignal` beenden. Im Browser schließt das die Verbindung, auf dem Desktop ruft `call.ts` `cancel_stream(streamId)` auf | beim Ordnerwechsel muss der alte Scan sofort enden; `invoke()` kennt keinen Abbruch. Beendet wird immer nur der **eigene** Zuhörer, nie der Scan eines anderen Tabs |
| A6 | Dev-Port 1440 | keine Kollision mit FnF (1420) und CC (1430) |

### Ordner und Scan

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A7 | **Erlaubte Wurzeln in beiden Hüllen**: im Server `PC_PHOTOS_ROOTS`, auf dem Desktop der Startordner und die zuletzt genutzten. Neue Wurzeln entstehen nur in Rust (Dialog oder Standardordner). Alles andere ist `outside_library` | die WebView kann keinen beliebigen Pfad öffnen; strenger als CC, wo der Desktop keine Wurzeln kennt |
| A8 | `LinkGuard` (CC A62): Datei-Links nur, wenn das Ziel in einer Wurzel liegt; Ordner-Links werden nie verfolgt | kein Ausbruch, keine Zyklen |
| A9 | Der Baum lädt je Ebene nach: ein `read_dir` pro aufgeklapptem Ordner. **Foto-Zahlen kommen nur aus schon gelesenen Scans**, gezählt wird dafür nie. Die Zahl gilt immer für den ganzen Unterbaum: ein rekursiver Scan liefert sie für alle Ordner darunter, ein flacher nur für Ordner ohne Unterordner | tausende NAS-Ordner; ein Zähler würde schlafende Platten wecken |
| A10 | Nicht gezeigt und nicht gescannt: Versteckte (`.`, `._*`), `@eaDir`, `#recycle`, `#snapshot`, `$RECYCLE.BIN`, `System Volume Information`, `lost+found` sowie Pakete `*.photoslibrary`, `*.photolibrary`, `*.aplibrary`, `*.lrdata`, `*.lrlibrary` | NAS-Ballast; der Zugriff auf eine Fotos-Mediathek löst auf macOS eine Rechteabfrage aus |
| A11 | `ScanHub` nach CC A13: ein Lauf je Ziel, höchstens 4 parallel, Teile ≤ 2 000 Einträge. **Abweichung:** verlässt der letzte Zuhörer den Ordner, endet der Scan | Durchklicken durch viele Ordner darf das NAS nicht beschäftigen |
| A12 | Scan-Cache als JSON je Ziel (Ordner + rekursiv), stale-while-revalidate, nur vollständige Scans werden geschrieben; höchstens 250 000 Fotos, dann `truncated` mit sichtbarem Hinweis | CC A12; Ordner erscheinen beim zweiten Mal sofort |
| A13 | **Stabile Ids**: `scanId` = SHA-256(Ordnerpfad, rekursiv), `photoId` = SHA-256(Dateipfad), je 16 Hex-Zeichen | die Bild-URL bleibt über Neustarts gleich, der Browser-Cache gilt weiter. Schutz bietet die Registry, nicht die Id |
| A14 | `PhotoRegistry`: nur gelistete Fotos werden ausgeliefert. LRU über Scans (Desktop 16, Server 64). Fehlt ein Scan (verdrängt, Server neu gestartet), öffnet das Frontend den Ordner einmal still neu | keine Pfade in URLs; ein Container-Update stört offene Tabs nicht |

### Bilder

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A15 | Schemata `pcthumb` und `pcphoto`, im Server `/thumb` und `/photo`: `<scanId>.<photoId>.<größe>?v=<mtime>`. Erfolg `immutable`, Fehler `no-store` | kein Base64 über IPC, kein Pfad in der URL |
| A16 | **Ein Decoder-Eingang** (`image/decode.rs`): Format nach Magic Bytes, Kopf vor den Pixeln, ≤ 16 384 px je Seite, ≤ 100 MP, Datei ≤ 256 MiB, `catch_unwind` | fremde Dateien sind feindlich (Vorlage FnF `duplicates/images.rs`) |
| A17 | **Speicherbudget statt fester Platzzahl**: jeder Decoder reserviert seinen geschätzten Bedarf aus einem gemeinsamen Topf (768 MiB); ein einzelnes größeres Bild läuft allein | vier gleichzeitige 100-MP-Bilder bräuchten sonst über 1 GiB, auf einem NAS zu viel |
| A18 | **HEIC/HEIF mit `zune-heic`** (reines Rust, MIT/Apache/Zlib), im Server und auf dem Desktop | iPhone-Fotos; Messung unten. Alternativen: `heic` ist AGPL, `libheif` ist C-Code für feindliche Dateien, ImageIO gibt es nur auf dem Mac |
| A19 | **Kamera-RAW über eingebettete JPEGs** (FnF `images/raw.rs`), dazu CR3 über einen kleinen Box-Leser. Kein eigenes RAW-Entwickeln | schnell, fail-closed, keine C-Bibliothek |
| A20 | **Orientierung genau einmal**: Thumbnails und skalierte Bilder sind fertig gedreht und tragen kein EXIF. Originale dreht der Browser. Bei HEIC dreht schon der Container (`irot`), die EXIF-Orientierung wird dort ignoriert | sonst doppelt gedrehte Fotos |
| A21 | **Farbprofil bleibt**: das ICC-Profil (≤ 64 KiB) kommt in jedes erzeugte JPEG; Graustufen bleiben Graustufen; bei CMYK entfällt es | iPhone-Fotos sind Display P3, ohne Profil wären alle Thumbnails blasser als das Original |
| A22 | Eigener EXIF-Leser (`image/exif.rs`) auf demselben begrenzten IFD-Leser wie RAW | ein Parser für JPEG, TIFF, RAW, HEIC, WebP und PNG; `kamadak-exif` liest TIFF-Dateien ganz in den Speicher |
| A23 | **Aufnahmedaten auf Abruf**: für das fokussierte Foto sofort, für den ganzen Ordner nur beim Sortieren nach Aufnahmedatum; Ergebnis im Scan-Cache | ein rekursiver Scan soll nicht jede Datei öffnen |
| A24 | Thumbnails 256/512/1024 px (lange Seite), JPEG q82, LIFO-Pool mit `min(4, Kerne − 1)` Threads; mehr als 1 000 wartende → älteste mit 503. Aus einem Dekodieren entstehen 256 und 512 zusammen | sichtbare Kacheln zuerst (CC A21, FnF 074) |
| A25 | Großansicht: Breiten 1600/2560/3840 oder 0 = volle Auflösung. **Original-Bytes**, wenn der Browser das Format kann und das Bild höchstens 1,25-mal so groß ist wie nötig; sonst skaliert (q90) und auf Platte gemerkt. Eigener Pool mit 2 Threads und Vorrang vor Thumbnails | ein 45-MP-JPEG für ein 1600-px-Fenster kostet im Browser rund 180 MB |
| A26 | Cache-Grenzen: Thumbnails 2 GiB, Großbilder 2 GiB, einstellbar, älteste zuerst weg | begrenzter Platz in appdata |
| A27 | SVG wird nicht gelistet. AVIF: Platzhalter im Raster, Original in der Großansicht, wenn der Browser es kann | XSS; für AVIF fehlt ein reiner Rust-Weg in `image` |

### Oberfläche

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A28 | GuiExpert 1.1.119: `TableSignalComponent`, `CoverGridFactory`, `coverGridFill`, **eingebaute Kachel-Navigation** | weder CC noch FnF nutzen das bisher (beide rechnen Breite und Cursor selbst) → Prüfung gleich in Phase 2 |
| A29 | Tasten-Aufteilung: Pfeile, `Home`/`End`, `PgUp`/`PgDn`, `Enter`, `Space` gehören der Table, alles andere dem `KeyboardDispatcher`. `Space` wird auf `ACTIVATE_CELL` gelegt | die Table meldet `Space` (Auswahl umschalten) als erledigt und stoppt das Ereignis; so führen Enter, Leertaste und Doppelklick über dasselbe `(cellActivated)` |
| A30 | Der Cursor ist ein Eintrags-Schlüssel im `PhotosStore` (Foto-Id oder Pfad einer Ordner-Kachel); `FocusModel` der Table und Großansicht folgen ihm. `PhotoEntry` bleibt dasselbe Objekt, Metadaten liegen daneben in einer Map | die Table hält den Fokus an der Objekt-Identität (`===`) |
| A31 | Großansicht als Ebene über Leisten, Baum und montiertem Raster (`inert`), kein Router. Der Inspector gehört der Shell und bleibt daneben angedockt; die Bühne passt sich der Restbreite an | Scrollposition und Fokus bleiben von selbst (CC A32); ein Inspector für beide Ansichten |
| A32 | Zoom, Verschieben und Drehen als eine CSS-Transformation; **100 % = 1 Bildpixel je Gerätepixel** | nur so lässt sich Schärfe auf HiDPI beurteilen; CC rechnet je CSS-Pixel |
| A33 | Aktionskatalog, Keymaps als JSON, ein `keydown`-Listener (CC A40–A42), Kontexte `modal` › `viewer` › `tree` › `grid` › `global` | ein Ort für Kürzel, Menü, Palette und Hilfe |
| A34 | Texte Englisch + Deutsch über Kataloge (`translatable`, CC A69); Farbschemata `dark` (Standard), `light`, `system` | die Infrastruktur ist da, nachträglich wird es teuer |
| A35 | Einstellungen mit einem Schema für Rust und TS (CC A67/A68); im Browser bleiben Geräte-Einstellungen im Browser | Tablet und PC am selben NAS behalten ihre Kachelgröße |
| A36 | Histogramm clientseitig per Canvas. Auf dem Desktop braucht `pcthumb` dafür `Access-Control-Allow-Origin` für die eigene Herkunft und `<img crossorigin>` | sonst sperrt der Browser das Auslesen des Canvas → Prüfung in Phase 2, **in der Tauri-App** (im Browser ist `/thumb` ohnehin gleiche Herkunft) |

### Server und Container

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A37 | `guard.rs`, `server.rs`, `events.rs`, `web.rs` aus CC (A59–A61) mit `X-PC-Request` und `PC_*` | geprüfter Zugangsschutz |
| A38 | **Foto-Wurzeln und App-Ordner überschneiden sich nie, in beiden Hüllen.** Der Server startet sonst nicht; auf dem Desktop lehnt Rust den Startordner mit `overlaps_app_data` ab (etwa `~` oder `/`, weil Einstellungen und Cache darunter liegen) | nur so gelten beide Regeln zugleich: nie unter dem Startordner schreiben und die App-Ordner des Systems nutzen |
| A39 | Container wie CC A66: root nur für `chown /config`, dann `setpriv … --no-new-privs` auf 99:100; keine zusätzlichen Capabilities | anders als FnF braucht ein reiner Betrachter keine Rechte |

## Regeln für den Code

1. `invoke()`/`Channel` nur in `core/backend/call.ts`, `fetch()` nur in `core/backend/http.ts`.
2. Pfade sind opake Strings aus Rust; kein Zerlegen im Frontend. `rel` dient nur Anzeige, Filter und Sortierung.
3. Pfade nie normalisieren; Such-Schlüssel in NFC und Kleinschreibung, Sortierung mit `Intl.Collator` (numeric).
4. Dateinamen nie in `innerHTML`, nie ins Server-Log.
5. Kein Schreibzugriff unter einer Foto-Wurzel. Ein Test durchsucht den Quelltext nach schreibenden `fs`-Aufrufen
   außerhalb von `fs_atomic`, `config_file` und den Cache-Modulen.
6. DTOs in Rust und TS gemeinsam ändern, mit Test. Fehler immer als `FsError { code, message, path }`.

## Übernommene Bausteine

| Baustein | Herkunft | Anpassung |
|---|---|---|
| `core/backend/*` | CC | `X-PC-Request`, `thumb`/`photo`, `AbortSignal` für Ströme |
| `core/actions/*`, `shortcut.ts` | CC | Kontexte `viewer` und `tree`, neuer Katalog |
| `shared/dialog/*`, `core/i18n`, `core/settings`, `core/theme`, `core/errors` | CC (ursprünglich FnF) | zwei Sprachen, eigenes Schema |
| Zoom-Mathematik (`reader-logic.ts`) | CC | Gerätepixel, Transformation statt Scrollen |
| `cover-retries.ts`, `FolderPicker`, Befehlspalette, Menüs | CC | umbenannt |
| Ordnerbaum (`imageoverview/folder-tree.ts`) | FnF | mehrere Wurzeln, `aria-setsize`/`aria-posinset`, Zahlen |
| `app.rs`, `scan*.rs`, `folders.rs`, `book_registry.rs`, `settings.rs`, `paths.rs`, `config_file.rs`, `fs_atomic.rs` | CC | Fotos statt Bücher; ohne Kategorien, ComicInfo, Jobs, Lesestand |
| `images/raw.rs`, Decoder, Thumbnail-Cache, LIFO-Pool | FnF | ICC, Speicherbudget, HEIC, CR3, EXIF |
| `server/`, `Dockerfile`, `docker/`, Workflows, `scripts/*.mjs` | CC | ohne C++-Stufe (kein UnRAR) |

**Bewusst nicht übernommen:** Archive, PDF, Duplikate, Einsortieren, Regal, Jobs, Papierkorb, Dateioperationen, 39 weitere
Sprachen.

## Messungen

**HEIC (30.12.2026)** – Apple M1 Max, Release-Build, Wegwerf-Projekt außerhalb des Repos, 11 iPhone-Fotos zu je 12 MP aus
`~/Pictures`:

| Decoder | Zeit je Foto |
|---|---|
| `zune-heic` 0.5.3, 1 Thread, Software (Weg des Servers) | 155–501 ms |
| `zune-heic`, 4 Threads, Software | 41–169 ms |
| `zune-heic`, Apple VideoToolbox (Weg der Mac-App) | 31–108 ms |
| `heif-oxide` 0.4.0 zum Vergleich | 50–168 ms |

Alle elf wurden dekodiert. Verglichen mit Apples `sips` (auf 1/8 verkleinert, Hochformate eingeschlossen) stimmt die
Ausrichtung überall, die mittlere Abweichung liegt bei 0,6–1,0 von 255, die größte bei 10. Alle elf tragen ein
548-Byte-Farbprofil. Fünf enthalten ein eingebettetes Vorschaubild mit 320 px, das `heif-oxide` in rund 3 ms liest: eine
mögliche spätere Beschleunigung für kleine Kacheln.

**Nicht gemessen:** NAS-CPU, Netzlaufwerke, große JPEGs, 48-MP-HEIC.

## Abhängigkeiten (über CC hinaus)

| Crate | Wofür | Anmerkung |
|---|---|---|
| `zune-heic` 0.5 | HEIC/HEIF | vom Autor von `zune-jpeg`, MSRV 1.89; erst seit Oktober 2026 veröffentlicht, darum `catch_unwind`, Größengrenzen und Tests mit kaputten Dateien. HEVC ist in manchen Ländern patentbehaftet |
| `image` 0.25 + `tiff` | TIFF | in CC nicht aktiviert |

Gegenüber CC entfallen `zip`, `tar`, `sevenz-rust2`, `unrar-ng-sys`, `hayro`, `quick-xml`, `trash` und die übrigen
Archiv- und PDF-Crates.
