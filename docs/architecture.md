# Architektur – Photo Commander

> **Stand:** Entwurf vom 30.12.2026, noch nicht freigegeben und noch nicht umgesetzt. Verträge, UI und Testplan des MVP:
> [`prompts/001-mvp.design.md`](../prompts/001-mvp.design.md).
> Vorbilder (gleicher Autor, MIT): `comic-commander-tauri` (**CC**) und `files-and-folders-tauri` (**FnF**).
> Bild-Decoder: kopierte Crates aus [`storytold/craft-libs`](https://github.com/storytold/craft-libs) (**craft**, MIT OR Apache-2.0), siehe A40.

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
| A8 | `LinkGuard` (CC A62): Datei-Links nur, wenn das Ziel in einer Wurzel liegt; Ordner-Links werden nie verfolgt. Fotos werden **erst geöffnet, dann geprüft**: `PhotoFile` fragt das System, wo die offene Datei liegt, und alles liest nur von diesem Handle | kein Ausbruch, keine Zyklen; ein Foto, das zwischen Prüfung und Öffnen gegen einen Link getauscht wird (Bilder warten in der Schlange), wird nicht ausgeliefert |
| A9 | Der Baum lädt je Ebene nach: ein `read_dir` pro aufgeklapptem Ordner. **Foto-Zahlen kommen nur aus schon gelesenen Scans**, gezählt wird dafür nie. Die Zahl gilt immer für den ganzen Unterbaum: ein rekursiver Scan liefert sie für alle Ordner darunter, ein flacher nur für Ordner ohne Unterordner | tausende NAS-Ordner; ein Zähler würde schlafende Platten wecken |
| A10 | Nicht gezeigt und nicht gescannt: Versteckte (`.`, `._*`), `@eaDir`, `#recycle`, `#snapshot`, `$RECYCLE.BIN`, `System Volume Information`, `lost+found` sowie Pakete `*.photoslibrary`, `*.photolibrary`, `*.aplibrary`, `*.lrdata`, `*.lrlibrary` | NAS-Ballast; der Zugriff auf eine Fotos-Mediathek löst auf macOS eine Rechteabfrage aus |
| A11 | `ScanHub` nach CC A13: ein Lauf je Ziel, höchstens 4 parallel, Teile ≤ 2 000 Einträge. **Abweichung:** verlässt der letzte Zuhörer den Ordner, endet der Scan | Durchklicken durch viele Ordner darf das NAS nicht beschäftigen |
| A12 | Scan-Cache als JSON je Ziel (Ordner + rekursiv), stale-while-revalidate, nur vollständige Scans werden geschrieben; höchstens 250 000 Fotos, dann `truncated` mit sichtbarem Hinweis | CC A12; Ordner erscheinen beim zweiten Mal sofort |
| A13 | **Stabile Ids**: `scanId` = SHA-256(Ordnerpfad, rekursiv), `photoId` = SHA-256(Dateipfad), je 16 Hex-Zeichen | die Bild-URL bleibt über Neustarts gleich, der Browser-Cache gilt weiter. Schutz bietet die Registry, nicht die Id |
| A14 | `PhotoRegistry`: nur gelistete Fotos werden ausgeliefert. LRU über Scans (Desktop 16, Server 64). Fehlt ein Scan (verdrängt, Server neu gestartet), öffnet das Frontend den Ordner einmal still neu | keine Pfade in URLs; ein Container-Update stört offene Tabs nicht |

### Bilder

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A15 | Schemata `pcthumb` und `pcphoto`, im Server `/thumb` und `/photo`: `<scanId>.<photoId>.<größe>?v=<mtime>-<dateigröße>`. Erfolg `immutable`, Fehler `no-store` | kein Base64 über IPC, kein Pfad in der URL; die Dateigröße, weil manche Programme das Datum behalten |
| A16 | **Ein Decoder-Eingang** (`image/decode.rs`): Format nach Magic Bytes, Kopf vor den Pixeln, ≤ 16 384 px je Seite, ≤ 100 MP, Datei ≤ 256 MiB, `catch_unwind` | fremde Dateien sind feindlich (Vorlage FnF `duplicates/images.rs`). Dahinter wählt eine Funktion die craft-Crate; nur `image/{decode,raw,meta}.rs` kennen sie |
| A17 | **Speicherbudget statt fester Platzzahl**: jeder Decoder reserviert seinen geschätzten Bedarf aus einem gemeinsamen Topf (768 MiB); ein einzelnes größeres Bild läuft allein. Ein zweiter Topf (256 MiB) gilt für die eingelesenen Dateien, auch beim Lesen der Metadaten; immer erst Datei, dann Decoder, so wartet niemand im Kreis. Originale gehen im Server stückweise von der Platte an den Browser. Bedarf je Pixel, gemessen: 1–8 Byte (JPEG, doppelt, wenn gedreht wird), 16–22 (HEIC), bis 40 (JPEG XL); die Werte stehen in `decode.rs` | vier gleichzeitige 100-MP-Bilder bräuchten sonst über 1 GiB, auf einem NAS zu viel |
| A18 | **HEIC/HEIF mit `craft-heif`** (reines Rust auf `heic-rs`, ohne `unsafe`), im Server und auf dem Desktop | iPhone-Fotos; liest auch das eingebettete Vorschaubild und die EXIF-Daten; Messung unten. `zune-heic` ist auf einem Kern etwas schneller und liegt noch näher an Apple, wäre aber eine zweite Quelle; der Unterschied ist nicht sichtbar. `heic` ist AGPL, `libheif` ist C-Code |
| A19 | **Kamera-RAW über eingebettete JPEGs** mit `craft-raw` (`embedded_preview_covering`), CR3 eingeschlossen. Raster und erstes Bild der Großansicht kommen immer daraus; entwickelt wird nur nach A42 | erspart den eigenen CR3-Leser und kennt mehr Hersteller als FnF `images/raw.rs` |
| A20 | **Orientierung genau einmal**: Thumbnails und skalierte Bilder sind fertig gedreht und tragen kein EXIF. Originale dreht der Browser. Bei HEIC (`irot`) und JPEG XL dreht schon der Decoder, die EXIF-Orientierung wird dort ignoriert | sonst doppelt gedrehte Fotos |
| A21 | **Farbprofil bleibt**: das ICC-Profil (≤ 64 KiB) kommt in jedes erzeugte JPEG; Graustufen bleiben Graustufen; CMYK rechnet `craft-cms` nach sRGB um | iPhone-Fotos sind Display P3, ohne Profil wären alle Thumbnails blasser als das Original |
| A22 | EXIF, XMP und CR3-Daten mit `craft-metadata`; bei HEIC und PSD liefern `craft-heif` und `craft-psd` den Block dazu | ein Leser für alle Formate statt eines eigenen |
| A23 | **Aufnahmedaten auf Abruf**: für das fokussierte Foto sofort, für den ganzen Ordner nur beim Sortieren nach Aufnahmedatum und im Blocksatz (A44, wegen der Maße); Ergebnis im Scan-Cache | ein rekursiver Scan soll nicht jede Datei öffnen |
| A24 | Thumbnails 256/512/1024 px (lange Seite), JPEG q82, LIFO-Pool mit `min(4, Kerne − 1)` Threads; mehr als 1 000 wartende → älteste mit 503; was im Server niemand mehr abwartet, wird nicht gemacht. Aus einem Dekodieren entstehen 256 und 512 zusammen | sichtbare Kacheln zuerst (CC A21, FnF 074) |
| A25 | Großansicht: Breiten 1600/2560/3840 oder 0 = volle Auflösung. **Original-Bytes**, wenn der Browser das Format kann und das Bild höchstens 1,25-mal so groß ist wie nötig; sonst skaliert (q90) und auf Platte gemerkt. Eigener Pool mit 2 Threads und Vorrang vor Thumbnails. JPEG schreibt `jpeg-encoder` (reines Rust) | ein 45-MP-JPEG für ein 1600-px-Fenster kostet im Browser rund 180 MB |
| A26 | Cache-Grenzen: Thumbnails 2 GiB, Großbilder 2 GiB, einstellbar, älteste zuerst weg | begrenzter Platz in appdata |
| A40 | **craft-libs als Kopie** unter `src-tauri/vendor/craft/`, fester Commit `a69b65c` (30.12.2026), eigener Cargo-Workspace. Kopiert: `image-codecs`, `heif`, `raw`, `metadata`, `psd`, `jxl` und was sie brauchen (`tiff`, `xml`, `crw`, `jpeg`, `png`, `dds`, `color`, `color-transform`, `cms`, vier gepatchte `jxl-*`) | als Git-Abhängigkeit lädt jeder CI- und Docker-Bau 240 MB, einen Release-Tag gibt es nicht, `main` ändert sich täglich, und die `jxl`-Patches gelten für Einbinder nicht. Auf crates.io liegt nur eine Kopie von Dritten (`xxun-craft-*`) |
| A41 | **Kopie so wenig wie möglich ändern**: `scripts/vendor-craft.mjs <commit>` holt die Crates neu, wirft Testabhängigkeiten und ungenutzte Verweise (`craft-video`) weg und spielt `vendor/craft/patches/*.patch` ein. Herkunft und Änderungen stehen in `vendor/craft/SOURCE.md` | rund 196 000 Zeilen fremder Code: Fehlerkorrekturen kommen nur mit, wenn das Neuholen ein Befehl ist |
| A42 | **RAW entwickeln, wo die eingebettete Vorschau zu klein ist** (`image/develop.rs`). `craft-raw` liefert nur Sensorwerte, für Sony nicht einmal eine Farbmatrix. Darum lernt die App je Foto Farbmatrix und Tonkurve vom Kamera-JPEG in der Datei. Entwickelt wird für `0` (alle Pixel) und für `1600s`/`2560s`/`3840s`; ohne `s` kommt weiter sofort die Vorschau. Die Großansicht zeigt erst die Vorschau und fragt nach `…s`, wenn jemand 300 ms stehen bleibt und die Vorschau kleiner ist als die Bühne; Nachbarn werden nie im Voraus entwickelt. Eigener Pool mit 1 Thread (das Entwickeln nutzt bis zu 8 Kerne), damit die Vorschauen beim Blättern nie warten. Voraussetzung: der Sensor hat mindestens 1,1-mal so viele Pixel je Seite und dasselbe Seitenverhältnis (2 %) wie die Vorschau. Geht etwas schief, bleibt es bei der Vorschau. `PhotoInfo.preview` nennt deren Größe | 100 % soll 100 % des Fotos heißen, und die Farben sollen beim Nachladen nicht springen. Ohne Entrauschen, Schärfen und Objektivkorrektur: ein Betrachter, kein Entwickler |
| A27 | SVG wird nicht gelistet. AVIF: Platzhalter im Raster, Original in der Großansicht, wenn der Browser es kann | XSS; der AVIF-Decoder von craft zöge mit `craft-video` weitere 121 000 Zeilen herein |

### Oberfläche

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A28 | GuiExpert 1.1.122: `TableSignalComponent`, `CoverGridFactory`, `coverGridFill`, **eingebaute Kachel-Navigation** | weder CC noch FnF nutzen das bisher (beide rechnen Breite und Cursor selbst) → in Phase 2 im Browser geprüft: Pfeile mit Umbruch am Zeilenende, `Home`/`End`, `PgUp`/`PgDn`, 20 000 Kacheln, Cursor bleibt beim Umfließen am Foto; `F2` und `⌘A/C/D` reicht die Table weiter |
| A29 | Tasten-Aufteilung: Pfeile, `Home`/`End`, `PgUp`/`PgDn`, `Enter`, `Space` gehören der Table, alles andere dem `KeyboardDispatcher`. `Space` wird auf `ACTIVATE_CELL` gelegt | die Table meldet `Space` (Auswahl umschalten) als erledigt und stoppt das Ereignis; so führen Enter, Leertaste und Doppelklick über dasselbe `(cellActivated)` |
| A30 | Der Cursor ist ein Eintrags-Schlüssel im `PhotosStore` (Foto-Id oder Pfad einer Ordner-Kachel); `FocusModel` der Table und Großansicht folgen ihm. `PhotoEntry` bleibt dasselbe Objekt, Metadaten liegen daneben in einer Map | die Table hält den Fokus an der Objekt-Identität (`===`) |
| A31 | Großansicht als Ebene über Leisten, Baum und montiertem Raster (`inert`), kein Router. Der Inspector gehört der Shell und bleibt daneben angedockt; die Bühne passt sich der Restbreite an | Scrollposition und Fokus bleiben von selbst (CC A32); ein Inspector für beide Ansichten |
| A32 | Zoom, Verschieben und Drehen als eine CSS-Transformation; **100 % = 1 Bildpixel je Gerätepixel** | nur so lässt sich Schärfe auf HiDPI beurteilen; CC rechnet je CSS-Pixel |
| A33 | Aktionskatalog, Keymaps als JSON, ein `keydown`-Listener (CC A40–A42), Kontexte `modal` › `viewer` › `tree` › `grid` › `global` | ein Ort für Kürzel, Menü, Palette und Hilfe |
| A34 | Texte Englisch + Deutsch über Kataloge (`translatable`, CC A69); Farbschemata `dark` (Standard), `light`, `system` | die Infrastruktur ist da, nachträglich wird es teuer |
| A35 | Einstellungen mit einem Schema für Rust und TS (CC A67/A68); im Browser bleiben Geräte-Einstellungen im Browser | Tablet und PC am selben NAS behalten ihre Kachelgröße |
| A36 | Histogramm clientseitig per Canvas. Auf dem Desktop braucht `pcthumb` dafür `Access-Control-Allow-Origin` für die eigene Herkunft und `<img crossorigin>` | sonst sperrt der Browser das Auslesen des Canvas; am 30.12.2026 in der Tauri-App auf macOS geprüft (im Browser ist `/thumb` ohnehin gleiche Herkunft) |
| A43 | **Einstellungen als Datei** `photo-commander-settings-JJJJ-MM-TT.json` (`format`, `version`, `appVersion`, `settings`, `keymap`), gebaut und gelesen im Frontend. Darin: alle Einstellungen mit Bereich `device` außer Pfaden, auch die auf Vorgabe, und die eigenen Kürzel. Nicht darin: `library.lastFolder`, die Grenzen des Caches, `library.json`. **Import:** Genannte Werte gelten genau so, fehlende und ungültige bleiben, wie sie sind; `keymap` ersetzt alle eigenen Kürzel, fehlt es, bleiben sie. Speichern: im Browser ein Download, auf dem Desktop Dialog und Rust (`export_settings`), nie in einen geöffneten Foto-Ordner (`in_photo_folder`, auch über Links). Der Server bekommt keinen schreibenden Endpunkt, ein Import im Browser ändert `keymap.json` deshalb nicht und sagt das | weil jeder Wert ausdrücklich darin steht, ist der abgedeckte Teil nach dem Import wie beim Export, auch wenn sich Vorgaben ändern; eine fremde Cache-Grenze leert den Cache oder füllt die Platte. Der Import beginnt mit einem Dialog, weil eine WebView die Dateiauswahl nur nach einem Klick in der Seite öffnet, nicht aus dem nativen Menü |
| A44 | **Blocksatz** (`grid.justified`, Taste `J`, Vorgabe aus): Zeilen mit Fotos in ihrem eigenen Format. Eine Table mit **einer Spalte**, eine Table-Zeile ist eine Foto-Zeile; `packPhotoRows` (rein, ohne DOM) bricht dort um, wo die Zeile der gewünschten Höhe am nächsten kommt, und verteilt die Restpixel. Gleiche Kacheln und Blocksatz sind zwei Komponenten (`UniformTiles`, `JustifiedTiles`) hinter `GridLayout`; `PhotoGrid` ist die Hülle um beide. Das Seitenverhältnis kommt aus den Metadaten (A23), bis dahin aus dem geladenen Thumbnail, sonst 4:3 | `CoverGridBodyModel` kennt nur gleich breite Kacheln, `colspan` schaltet `keepCellsOnScroll` ab. Für die Table ist die Zeile eine Zelle, darum liegen Cursor, Tasten und Klicks in `JustifiedTiles`. Ändern sich die Zeilen, wird **ein** Foto festgehalten (Cursor, wenn er zu sehen ist, sonst das oberste) und einmal gezeichnet; die Kacheln samt `<img>` ziehen in die neuen Zeilen um. Der eigene, verzögerte Resize der Table ist abgeschaltet, weil er keinen Anker kennt; auf `resize` des Fensters zeichnet sie trotzdem selbst, darum läuft unser Umbau davor (Capture) |
| A45 | **Kontextmenü** für Foto, Ordner (Baum, Kachel, neben den Kacheln = der angezeigte Ordner) und Großansicht: ein `ContextMenuService` (was offen ist und was darin steht), eine Komponente im Wurzelelement, die Liste `MenuList` teilt es mit den Knopfmenüs. Wer es öffnet, setzt wie bei einem Klick zuerst den Cursor; die Einträge sind Aktionen aus dem Katalog. Tasten `Umschalt + F10` und Menütaste als eigene Aktion je Kontext (`tree.menu`, `grid.menu`, `viewer.menu`). Langes Drücken: `LongPress` schickt `contextmenu` selbst, wo der Browser es nicht tut, und schluckt den Klick beim Loslassen. Im Browser liegt der Rest, der sonst nur eine Taste hat, hinter „⋯“ in der Werkzeugleiste. `FolderListing.location` ist der Pfad eines Ordners zum Anzeigen | Safari auf iPhone und iPad kennt kein `contextmenu`; Windows und Linux schicken es auch für die Taste, aber an das Element mit dem Fokus statt an die Kachel. Das offene Menü liegt über der ganzen App: ein Klick daneben schließt nur, statt das Foto zu vergrößern oder einen Ordner zu öffnen. Die Diashow wartet so lange, sonst träfe „Herunterladen“ schon das nächste Foto. Sind alle Leisten ausgeblendet, steht der Weg zurück im Menü: ohne Tastatur gäbe es im Raster keinen. Ein Pfad ist im Frontend undurchsichtig (A3), darum nennt der Kern den zum Anzeigen; ein Server sagt damit nicht, wo die Ordner eingehängt sind |

### Server und Container

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A37 | `guard.rs`, `server.rs`, `events.rs`, `web.rs` aus CC (A59–A61) mit `X-PC-Request` und `PC_*` | geprüfter Zugangsschutz |
| A38 | **Foto-Wurzeln und App-Ordner überschneiden sich nie, in beiden Hüllen.** Der Server startet sonst nicht; auf dem Desktop lehnt Rust den Startordner mit `overlaps_app_data` ab (etwa `~` oder `/`, weil Einstellungen und Cache darunter liegen) | nur so gelten beide Regeln zugleich: nie unter dem Startordner schreiben und die App-Ordner des Systems nutzen |
| A39 | Container wie CC A66: root nur für `chown /config`, dann `setpriv … --no-new-privs` auf 99:100; keine zusätzlichen Capabilities | anders als FnF braucht ein reiner Betrachter keine Rechte |

### Sidecars, Entwicklung, Export & MCP (`A46–A62`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A46 | **Original-Schutz-Invariante**: `write_guard.rs` ersetzt `read_only.rs`. Schreibzugriffe in Foto-Wurzeln sind statisch auf kontrollierte Module begrenzt (`sidecar_store.rs` für `.photo-commander.json` und `<foto>.json`/`<foto>.<nn>.json`; ab M5 zusätzlich `export_writer.rs`). Originale werden niemals verändert und ausschließlich lesend über `PhotoFile::open` geöffnet | sichere nicht-destruktive Metadaten und Bearbeitungen ohne Gefahr für Originale |
| A47 | **Server standardmäßig Read-Only (`PC_WRITABLE=false`)**: Alle Schreibbefehle liefern 403 `read_only`, solange `PC_WRITABLE=true` nicht explizit gesetzt ist; `LibraryState.capabilities` teilt dem Frontend den Modus mit | 100 % abwärtskompatibel für `:ro`-Mounts auf NAS/Unraid |
| A48 | **Hybride Sidecar-Ablage**: `.photo-commander.json` bündelt alle Tags eines Ordners für 1-Read-Performance am NAS; Einzel-Seitendateien (`<foto>.json`) entstehen erst bei Bildbearbeitung und spiegeln den `tags`-Block mit UTC-`updatedAt` (bei Konflikt gewinnt der neuere Zeitstempel) | schnell auf langsamen Netzlaufwerken, kein Dateimüll, portabel beim Kopieren bearbeiteter Fotos |
| A49 | **Stabile Varianten-IDs ohne Pfad in URLs**: Basis-Foto behält `photo_id(path)`, Variante `nn` erhält `variant_id(path, nn) = SHA-256(path + "\0" + nn)[..16]`. `PhotoEntry` trägt `sourceId`, `variant` und optional `variantLabel`/`editHash`. Varianten teilen die EXIF-/Maß-Metadaten ihres Originals (`sourceId`) ohne mehrfaches Einlesen | bestehende URL-Prüfung, `PhotoRegistry`, Cache und GuiExpert-Objektidentität (`A30`) bleiben intakt |
| A50 | **Offene JSON-Schemas (Draft 2020-12)** unter `docs/schemas/{folder-index,sidecar}-v1.schema.json`; unbekannte Felder und `EditOp`-Typen bleiben beim Roundtrip erhalten | menschenlesbar, diffbar, zukunftssicher |
| A51 | **Atomares Schreiben mit Ordner-Mutex**: Sidecars und Ordner-Index werden über `fs_atomic::write_atomic` geschrieben und pro Ordner serialisiert; Symlink-Ziele und Foto-Endungen werden hart abgewiesen | keine defekten JSON-Dateien bei Absturz oder parallelen Zugriffen |
| A52 | **Geordnete Aktionskette (`ops: EditOp[]`)**: Alle 16 Bildoperationen (`image/edit/`) laufen strikt in Array-Reihenfolge; Löschen/Deaktivieren/Umsortieren mittendrin bleibt immer gültig; unbekannte Ops bleiben erhalten | transparente, vollständig rücknehmbare nicht-destruktive Entwicklung |
| A53 | **Linear-`f32`-Entwicklungspipeline**: `develop::develop_linear` hält RAW-Sensor-Headroom `> 1,0` im linearen `f32`-Arbeitsbild (`WorkingImage`) für echte Lichter-Wiederherstellung | voller RAW-Dynamikumfang für Belichtung, Lichter und Tiefen |
| A54 | **Geteilte Golden-Vektoren (`tests/edit-vectors.json`) & `1600u`/`2560u`-URL**: Unbearbeitete Arbeitsbilder über Suffix `u` und gemeinsame Testvektoren sichern Pixelidentität zwischen Rust und Frontend-Editor. Live-Vorschau läuft über WebGL2 (mit Canvas2D-Fallback) nahtlos in der Zoom/Pan-Bühne; im Editor-Modus legt `[` / `]` eine persistente `rotate`-Op an, außerhalb des Editors bleibt es die flüchtige Ansichts-Drehung | 60-fps-Live-Vorschau ohne Abweichung vom Export und ohne Regression im Read-Only-Betrachter |
| A55 | **Entwickelte Thumbnails & Vorschauen im Disk-Cache**: `ImageService` nutzt `cache::key_edited` mit `editHash` und umgeht `serve_original` bei aktiven Ops; unbearbeitete Fotos behalten 100 % den schnellen Original-Pfad | null Overhead für unbearbeitete Fotos, konsistente Vorschauen in Raster & Viewer |
| A56 | **Export-Hub mit Budget, Fortschrittsstrom & Kurzzeit-Download-Tokens (`export_hub.rs`)**: Begrenzte Parallelität (`min(2, Kerne/2).max(1)` für Full-RAW, `min(4, Kerne)` sonst) am gemeinsamen `Budget` (`A17`), Abbruch über `AbortSignal`/`cancel_stream` (`A5`) und einmalige Download-Tokens (`/export/<token>`, 5 min TTL, Store-ZIP bei ≥ 2 Dateien) auch bei `PC_WRITABLE=false` | kein OOM bei 61-MP-Stapeln, sicherer Browser-Export auch im Read-Only-Server |
| A57 | **Rein-Rust-Export mit Farbmanagement, EXIF & eisernem Original-Schutz (`export_writer.rs`)**: Exportiert JPEG (q60–100), PNG (8/16-Bit), WebP und TIFF (8/16-Bit) über die bestehenden `craft`-Codecs, konvertiert Farbräume über `craft-cms` (`srgb`, `displayP3`, `original`), übernimmt optional EXIF mit `Orientation = 1` ohne alte Thumbnails und lehnt jedes Überschreiben eines Originals hart mit `would_overwrite_original` (HTTP 409) ab | volle Entwicklungsqualität ohne C-Abhängigkeiten und ohne Risiko für Originale |
| A58 | **Presets & Batch-Entwicklung (`presets.rs`, `batch_apply_ops`)**: Wiederverwendbare Rezepte in `<config>/presets/<slug>.json` (Schema `docs/schemas/preset-v1.schema.json`) und atomares Mehrfach-Anwenden (`replaceTypes`, `append`, `replaceAll`) unter Erhalt unbekannter Forward-Compat-Ops | reproduzierbare Looks und schneller Multi-Entwicklungs-Workflow |
| A59 | **`photo-commander-mcp` als eigener Workspace-Crate (`src-tauri/mcp/`)**: Baut direkt auf `pc_lib` ohne `desktop`-Feature (kein Tauri/WebKit/GTK). Spricht MCP `2025-03-26` (JSON-RPC 2.0, 12 Tools, 3 Resources) über `stdio` (Standard) sowie optional `--http <ip:port>` (Streamable HTTP `POST /mcp`). Im `photo-commander-server` optional per `PC_MCP_ENABLED=true` (Standard `false` → 404) unter `POST /mcp` hinter `guard.rs` (Passwort, `PC_ALLOWED_HOSTS`, `Origin`/`Sec-Fetch-Site`, `PC_WRITABLE`) zuschaltbar | ein Kern (`AppCore`) für Desktop, Server und KI-Agenten ohne Code-Duplikation und ohne WebKit-Abhängigkeit |
| A60 | **MCP-Sicherheit (Fail Closed & Read-Only-Standard)**: Start ohne `--roots`/`PC_PHOTOS_ROOTS`, mit relativen/`..`-Pfaden oder bei Überlappung mit `--config-dir`/`--cache-dir` (`A38`) schlägt fehl. Standard ist Read-Only (`--writable`/`PC_WRITABLE=true` aus): alle 6 schreibenden Tools werden in `tools/list` ausgeblendet und bei Direktaufruf serverseitig mit `read_only` abgelehnt. `delete_variant` löscht nie Originale, `export_photos` schützt Originale (`would_overwrite_original`) und begrenzt Batches auf 500 Fotos; keine Dateinamen im Log; `write_guard.rs` prüft `mcp/src/` mit ab | sicherer Einsatz autonomer KI-Agenten auf privaten Fotosammlungen unter identischem Original-Schutz |
| A61 | **Leere Dateien aufräumen**: Werden alle Tags eines unbearbeiteten Fotos auf Standard zurückgesetzt, entfällt sein Eintrag in `.photo-commander.json`; eine leere `.photo-commander.json` wird entfernt | saubere Ordner ohne Rückstände |
| A62 | **Scan-Integration ohne zusätzliche Syscalls**: `scan::walk` sammelt `.photo-commander.json` und `<foto>.json` im bestehenden `read_dir`-Durchlauf ein; unveränderte Einzel-Sidecars kommen aus dem Scan-Cache | 1 000 Fotos im NAS-Ordner erfordern höchstens 1 JSON-Read |

### Generische Masken & lokale Portrait-Retusche (`A63–A70`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A63 | **Lokale Anpassungen als eigener Op-Typ `masked` (`sidecar-v1`)**: Eine `masked`-Op kapselt `role`, `opacity`, `invert`, `mask: { shapes[], range? }` und `ops[]` (ohne Verschachtelung oder Geometrie-Ops). Ältere Versionen erkennen `masked` als unbekannte Op, erhalten sie unverändert und überspringen sie beim Rendern | verhindert, dass ältere Versionen lokale Korrekturen fälschlich global anwenden (`A50`) |
| A64 | **Vektor-SDF-Masken statt Raster-Bitmaps**: Alle Maskenformen (`polygon`, `brush`, `radial`, `linear`) liegen als kompakte normierte Koordinaten `[0, 1]²` im JSON-Sidecar und werden in Rust, WebGL2 (`R16F`/`R8`-FBO) und Canvas2D auf jeder Zielauflösung mit `≤ 1/255` Abweichung ausgewertet (`tests/edit-vectors.json`) | auflösungsunabhängig für 256-px-Thumbnails bis 61-MP-Exporte, diffbar, keine Binärdateien im Foto-Ordner (`A46`, `A54`) |
| A65 | **Strikte Trennung von Erkennung und Rendering**: Detektoren laufen genau einmal auf einer Arbeitsvorschau (`≤ 1 600 px`) und liefern reine Vektor-Polygone + Oklab-Kalibrierung. Thumbnails, Live-Editor und Export führen niemals eine Erkennung aus | 60-fps-Bearbeitung und schneller Export ohne ML-Overhead |
| A66 | **Oklab-Neutralisierung (`neutralize`) + Farb-/Helligkeits-Range-Gate (`OklabRange`)**: `neutralize` arbeitet wahrnehmungsgleich in Oklab (`yellowReduce`, `redReduce`, `floorB`, `warmthPreserve`, `lift` mit Tiefen-/Glanzlicht-Schutz). Das optionale `OklabRange`-Gate filtert auf Eingangspixeln Zahnfleisch, Lippen und dunkle Zahnzwischenräume weich heraus | natürliche, harmonische Zahnaufhellung ohne „Tipp-Ex“- oder Blaustich-Artefakte |
| A67 | **Konservative BBox-Beschneidung & FBO-Caching**: In Rust begrenzt die exakte Pixel-BBox aller aktiven Maskenformen die innere Auswertung (invertierte/leere Masken fallen auf Vollbild zurück); im WebGL2-Editor werden SDF-Masken-FBOs über `maskGeometryCacheKey` gecacht, sodass Regler-Ziehen die Maske nicht neu rastert | flüssige Live-Vorschau und geringe Export-Mehrkosten bei kleinen Masken |
| A68 | **Zweistufige lokale Zahnerkennung (`image/detect/`)**: Stufe B (`teeth_seed.rs`, 0 neue Crates) findet ab einem Klickpunkt per Oklab-Smart-Seed, geodätischem Region-Growing und Douglas-Peucker den Zahnbogen inkl. automatischer Foto-Kalibrierung. Stufe A (`faces.rs`, Cargo-Feature `face-detect`, Default aktiv) nutzt pures Rust `tract-onnx` mit zwei lokal gebündelten, permissiv lizenzierten ONNX-Modellen (YuNet MIT 227 KB + MediaPipe FaceMesh Apache-2.0 2,35 MB), erkennt alle lächelnden Gesichter inkl. Gruppenfotos, schätzt pro Gesicht die Augenweiß-(Sclera-)Referenz und übergibt jeden offenen Mund an Stufe B | 100 % offline, kein C++-Build im Container, ~22–43 ms pro Foto, sofort einsatzbereit auf Desktop, NAS und MCP |
| A69 | **Read-Only-Erkennung in allen Hüllen (`detect_portrait_masks`)**: Der Command und das 13. MCP-Tool `detect_portrait_masks` schreiben niemals auf Platte und sind auch bei `PC_WRITABLE=false` / ohne `--writable` verfügbar (`A46`, `A60`) | sichere Vorschau- und Analyse-Workflows im Read-Only-Modus |
| A70 | **Reines Rust ohne C++-Abhängigkeiten für ML-Inferenz**: `tract-onnx` (mit optionalem Feature `face-detect`) kompiliert im `rust:1-slim-trixie`-Container ohne `g++`, `cmake` oder externe Laufzeiten (`onnxruntime`) | hält den NAS-/Docker-Build schlank, reproduzierbar und wartungsarm |

### Portrait- & Beauty-Retusche-Suite (`A71–A78`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A71 | **Gemeinsamer Single-Pass-Gesichtsanalysator (`extract_faces` in `image/detect/faces.rs`)**: YuNet + MediaPipe FaceMesh laufen genau einmal pro Anfrage (~22–43 ms) und liefern pro Gesicht 468 Landmarks, Sklera-Referenz `(L_sclera, b_sclera)` und Wangen-/Stirn-Hautreferenz `(L_skin, a_skin, b_skin)`. Alle 12 Ziele (`teeth`, `eyes`, `iris`, `blemishes`, `skin`, `underEyes`, `wrinkles`, `lips`, `dodgeBurn`, `faceContour`, `quickPortrait`, `beautySuite`) teilen denselben Durchlauf | keine Mehrfach-Inferenz bei Mehrstufen-Workflows und adaptive Hautton-Kalibrierung über Fitzpatrick I–VI ohne feste RGB-Schwellen |
| A72 | **Beleuchtungsangepasstes Patch-Healing (`op: "spotHeal"`) via 2D-Oklab-Ebenenabgleich**: 16 deterministische Ring-Samples auf $r = 1{,}05 R$ um Ziel & Quelle fitten eine geschlossene 2D-Beleuchtungsebene je Oklab-Kanal $(L, a, b)$; bearbeitet auf 61 MP nur die Spot-Bounding-Boxes | erhält echte Hautporen, liefert nahtlose Übergänge auf gekrümmten Wangen und sichert `≤ 1/255`-Parität über Rust/WebGL2/Canvas2D |
| A73 | **2-Band-Frequenztrennung (`op: "skinSmooth"`) via separablem Cross-Bilateral-Filter in Oklab**: Trennt feine Hautporen ($H_L = L - L_{\text{fein}}$) von großflächiger Unruhe ($L_{\text{grob}}$), glättet Oklab-$(a, b)$-Farbflecken unabhängig von der Luminanz, schützt Kanten (`edgeProtect`), dämpft Stirn-/Nasenglanz (`shineReduce`) und nutzt gepaddetes ROI-Clipping in `mask.rs` (`A67`) | natürliche Hautglättung ohne Wachspuppen-Effekt bei pixelgenauer Parität und schnellem Export |
| A74 | **Selektives Tal-Aufhellen (`op: "wrinkleReduce"`) statt Weichzeichnen**: Teilt den separablen Bilateral-Kern aus `A73` und hebt ausschließlich dunkle Faltentäler $v = \max(0, L_{\text{grob}} - L_{\text{fein}})$ mit anatomischem Tiefenschutz (`depthProtect`) und harter Obergrenze (`0.75`) an (*Auto-Micro-Dodge*) | bewahrt Charakter und Poren, 5 einzeln schaltbare Gesichtszonen (*Stirn*, *Zornesfalte*, *Krähenfüße*, *Nasolabial*, *Marionette*) |
| A75 | **Kompakt-gestütztes diffeomorphes $C^2$-Warp-Feld (`op: "faceContour"`)**: 14 semantische Gesichts-Regler kompilieren deterministisch auf bis zu 24 analytische Push-/Scale-Kerne pro Gesicht mit streng kompaktem Träger $w(q) = (1 - q^2)^3$ ($w = 0$ für $q \ge 1$) und Faltfreiheits-Schranken ($|\mathbf{d}| \le 0{,}35 R$, $|k| \le 0{,}25$); `RenderQuality::Fast` (bilinear = WebGL2) und `High` (4×4 Catmull-Rom) | Hintergründe außerhalb der Gesichts-BBox bleiben 100 % unverzerrt; Live-Sculpting bei 60 fps |
| A76 | **WebGL2-FBO-Pool-Erweiterung (3 → 4 Farbslots) & Overlay-Mitverformung**: Maskierte 2-Pass-Cross-Bilateral-Filter lesen Original als Guide und schreiben in Zwischen-/Zieltexturen ohne Aliasing; `transformOverlayWarp` verformt aktive `O`-Masken-Overlays durch `faceContour` mit | konsistente 60-fps-Vorschau auch bei kombinierten maskierten Filtern und Kontur-Verformungen |
| A77 | **`v2.0.0`-sicheres `retouchRole`-Metafeld & abwärtskompatible `DetectMasksResponse`**: `masked.params.role` bleibt im `v2.0.0`-Enum (`teeth\|eyes\|sky\|custom`), neue spezialisierte UI-Rollen (`skin`, `underEyes`, `wrinkles`, `iris`, `lips`, `dodge`, `burn`) stehen in `retouchRole`; `DetectMasksResponse` ergänzt `suggestedOps[]` bei Erhalt von `suggestedOp` | 100 % Vorwärtskompatibilität mit `v1.2.0` und `v2.0.0` unter `sidecar-v1.schema.json` (`version: 1`) |
| A78 | **Koordinatenfreie Smart Portrait Profiles für Stapelverarbeitung (`apply_portrait_profile`)**: Bildgebundene Masken bleiben beim normalen Kopieren ausgespart; Smart Portrait Profiles speichern nur Stil & Intensität (*Natürlich*, *Studio*, *Editorial*) und wenden sie per lokaler Gesichtserkennung individuell auf jedes Zielportrait in Desktop, Server und MCP an | fehlerfreie Stapel-Retusche über ganze Serien ohne Masken-Versatz |

### Portrait-Workflow Pro (`A79–A88`)

| Nr. | Entscheidung | Begründung |
|---|---|---|
| A79 | **Lokale Portrait-Qualitätsanalyse (`image/detect/quality.rs`) auf dem 468-Punkt-FaceMesh**: Berechnet pro Gesicht deterministisch *Eye Aspect Ratio* (EAR, Blinzelstatus `open \| squinting \| closed`), Laplacian-Augenschärfe (`0..100` auf der 1600-px-Vorschau) und normierten Augen-Mittelpunkt (`bestEye`). Strikt Read-Only (`A69`) mit In-Memory-LRU-Cache je `(photo_id, mtime, size)` | schnelles Culling, 1-Klick-Augen-Zoom und Vergleichsansicht ohne Schreibzugriffe im Foto-Ordner und ohne neue ML-Modelle |
| A80 | **Streifen-Patch-Healing (`op: "lineHeal"`) entlang einer Polylinie mit 2D-Oklab-Ebenenabgleich**: Erweitert `A72` auf Polylinien (`points`, `width`, `offset`) mit 16 deterministischen Flanken-Stützpunkten im Abstand `1,25 × width` beidseits | entfernt abstehende Haare und Fussel mit echter Haut-/Stofftextur bei `≤ 1/255`-Parität über Rust, WebGL2 und Canvas2D |
| A81 | **Hautton-Angleichung & Rötungs-Kontrolle (`op: "skinTone"`) in Oklab-Polarkoordinaten**: Dreht den Oklab-Farbwinkel $\theta = \operatorname{atan2}(b, a)$ im Haut-Sektor Richtung Referenz-Wange (`targetHueRad`, `uniformity`), dämpft isoliert übermäßiges $+a$ (`rednessReduce`) und schützt Lippen/Lichter (`protectLips`) | harmonischer Hautton über Gesicht, Hals und Hände (Fitzpatrick I–VI), einzeln und maskiert einsetzbar |
| A82 | **Kanten-bewusster Auto-Mask-Pinsel (`autoMask` an `MaskShape::Brush`)**: Optionales Feld `{ strength, refLab, tolerance }` multipliziert die analytische Pinsel-SDF pixelgenau mit einem weichen Oklab-Distanz-Gatter gegen die Startfarbe | schützt Brauen, Wimpern und Haaransatz beim Nachpinseln ohne Bitmap-Masken; abwärtskompatibel unter `sidecar-v1` |
| A83 | **Deterministisches Auto-Headshot-Framing (`detect/framing.rs` + `apply_headshot_framing`)**: Nutzt Augen-Rollwinkel, Gesichtsbreite und Augenmitte aus `extract_faces()` (`A71`) für reproduzierbare Ausschnitts-Vorlagen (*LinkedIn 1:1*, *Portrait 4:5*, *Print 2:3*, *Passbild*) einzeln und im Batch | konsistente Business- und Serien-Ausschnitte als reine, rücknehmbare `crop`-Op |
| A84 | **Serien-Angleichung über Wangen-Referenz (`detect/series_match.rs` + `match_series_look`)**: Misst Ziel-Luminanz und Farbtemperatur-Proxy der Referenz-Wange nach deren aktiven Ops und löst geschlossene Deltas für `exposure` (`±2,0 EV`) und `whiteBalance` (`±45`) | wiederholbarer, nicht-destruktiver Look-Abgleich über ganze Porträt-Serien |
| A85 | **3-Wege Color Grading (`op: "colorGrading"`)**: Getrennte Farbton-, Sättigungs- und Luminanz-Kontrollen für Schatten, Mitten und Lichter plus `balance` und `blending` mit glatten $C^1$-Luminanzgewichten | konsistente filmische Porträt-Looks mit exakter `≤ 1/255`-Parität in Rust, WebGL2 und Canvas2D (`A54`) |
| A86 | **Lokale Motiv-/Hintergrund-Trennung (`detect/subject.rs`) & `op: "portraitBokeh"`**: Genau ein lokal gebündeltes Apache-2.0-ONNX-Segmentierungsmodell (*MediaPipe Selfie Segmentation*, 452 KB in `tract-onnx` hinter `face-detect`, 0 C/C++) erzeugt eine kompakte Matte (`16..=64` R8 Base64, ≤ 4096 B) bzw. Kontur-Polygon; `portraitBokeh` rendert vordergrund-bewussten separablen Hintergrund-Blur (4-Slot-FBO-Pool) ohne Farb-Bluten plus `bgExposure`/`bgSaturation`. Ohne `face-detect` sauberer `501 detection_unavailable`-Fallback | realistischer Hintergrund-Bokeh und Subject-Pop offline auf Desktop, NAS und MCP bei `≤ 1/255`-Parität |
| A87 | **Export-Profile (`<config>/export-profiles/*.json`) & reines Rust-Wasserzeichen (`image/watermark.rs`)**: 3 schreibgeschützte Standardprofile (*Web/Social*, *Print 16-Bit TIFF*, *Kunden-Vorschau*) plus eigene Profile ausschließlich unter `<config>` (`A38`); deterministisches Text-Wasserzeichen mit eingebettetem 5×7-Bitmap-Font (ASCII + `ÄÖÜäöüß©·–—`) direkt auf dem temporären Export-`WorkingImage` | konsistente Ziel-Exporte und Wasserzeichen ohne System-Fonts, ohne C/C++ (`A41`) und ohne Änderung an Originalen |
| A88 | **Gehärteter Unraid-Kunden-Proofing-Modus (`PC_PROOFING`, `server/src/proofing.rs`, `proofing_store.rs`)**: Standardmäßig aus (`false` → `404`). Aktiv nur mit Pflicht-Passwort `PC_PROOFING_PASSWORD` (Fail Closed), eigenem Basic-Auth-Realm (strikt getrennt von `/api/*`, `/photo/*`, `/download/*`, `/mcp`), Vorschauen ≤ 1 600 px ohne EXIF mit optionalem `PC_PROOFING_WATERMARK` und atomarer Speicherung von Favoriten/Kommentaren ausschließlich unter `<config>/proofing/<galleryId>.json` | sichere Kunden-Bildauswahl direkt vom NAS bei vollständig schreibgeschütztem `:ro`-`/photos`-Mount (`A46`, `A38`) |

## Regeln für den Code

1. `invoke()`/`Channel` nur in `core/backend/call.ts`, `fetch()` nur in `core/backend/http.ts`.
2. Pfade sind opake Strings aus Rust; kein Zerlegen im Frontend. `rel` dient nur Anzeige, Filter und Sortierung.
3. Pfade nie normalisieren; Such-Schlüssel in NFC und Kleinschreibung, Sortierung mit `Intl.Collator` (numeric).
4. Dateinamen nie in `innerHTML`, nie ins Server-Log.
5. Originale sind strikt unveränderlich (A46). `write_guard.rs` prüft den gesamten Quelltext (`src/`, `server/src/`, `mcp/src/`) darauf, dass nur die ausdrücklich freigegebenen Module schreiben (`fs_atomic`, `config_file`, `presets`, `export_profiles`, `proofing_store`, Cache-Module, `settings_export` außerhalb von Foto-Ordnern sowie `sidecar_store` für JSON-Seitendateien und `export_writer` für Export-Ausgaben unter strengem Original-Schutz).
6. `vendor/craft` nie von Hand ändern, nur über einen Patch (A41); `clippy` läuft mit `--no-deps`, `fmt` und Lint lassen den Ordner aus.
7. DTOs in Rust und TS gemeinsam ändern, mit Test. Fehler immer als `FsError { code, message, path }`.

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
| Decoder-Schranken, Thumbnail-Cache, LIFO-Pool | FnF | ICC, Speicherbudget; `images/raw.rs` entfällt zugunsten von `craft-raw` |
| Bild-, RAW- und EXIF-Decoder | craft | unverändert bis auf A41 |
| `server/`, `Dockerfile`, `docker/`, Workflows, `scripts/*.mjs` | CC | ohne C++-Stufe (kein UnRAR) |

**Bewusst nicht übernommen:** Archive, PDF, Duplikate, Einsortieren, Regal, Jobs, Papierkorb, Dateioperationen, 39 weitere
Sprachen.

## Messungen

30.12.2026, Apple M1 Max, Release-Build, Wegwerf-Projekte außerhalb des Repos, Fotos aus `~/Pictures` (nur gelesen).

**HEIC**, 13 iPhone-Fotos zu je 12 MP, alle von beiden Decodern gelesen:

| | `craft-heif` | `zune-heic` 0.5.3 |
|---|---|---|
| 1 Thread | 230–594 ms | 153–567 ms |
| mehrere Threads | 31–137 ms (alle Kerne) | 42–180 ms (4 Threads) |
| mittlere Abweichung von Apples `sips`, auf 1/8 verkleinert | 0,20–0,31 von 255, höchstens 3 | 0,05–0,12 von 255, höchstens 3 |

Ein eingebettetes Vorschaubild mit 320 px haben 6 der 13 Fotos, `craft-heif` liest es in 2–4 ms. Kamera, Objektiv und
Aufnahmezeit las `craft-metadata` bei allen.

**RAW entwickeln** (A42), 8 ARW der ILCE-7RM4 mit 61 MP, 117 MB je Datei, M-Serie-Mac: Kopfdaten 1 ms, Sensordaten lesen
7–24 ms, für 2560 px 0,32–0,41 s, alle Pixel 0,34–0,45 s, dazu 0,35–0,5 s für das JPEG (5–24 MB). Mittlere Abweichung vom
Kamera-JPEG, auf 800 px verkleinert: 0,3–1,3 % des Wertebereichs. Lage der Bilder zueinander: auf 1 px bei 1616 px genau.

**RAW**, 5 iPhone-DNGs zu 22–31 MB: eingebettetes JPEG mit 12 MP in rund 5 ms gefunden, EXIF in rund 2,5 ms.

**JPEG und PNG**, 13 Dateien: `craft-image-codecs` ist so schnell wie `image` allein (12 MP in 20–34 ms, 20 MP in rund 80 ms).
Bei 12 Dateien sind die Pixel gleich; die dreizehnte hat Durchsichtigkeit und wurde nicht verglichen.

**Weitere Formate**, je ein erzeugtes Bild geschrieben und wieder gelesen: TIFF, WebP, GIF, BMP, TGA, ICO, PNM, QOI, HDR,
JPEG XL (verlustfrei, pixelgleich), PSD und PSB. Echte Dateien dieser Formate lagen nicht vor.

**Kopie von craft-libs** (A40): baut im geplanten Aufbau, rund 196 000 Zeilen Rust, 13 MB, Release-Build 29 s.

**Lokale Portrait-Erkennung** (A68), Apple Silicon, Release-Build (`tract-onnx` 0.23.12): Modell-Laden & -Optimierung einmalig pro Prozess 40 ms (YuNet) + 46 ms (MediaPipe FaceMesh); Inferenz auf Hochzeits- und Gruppenfotos 17–20 ms (YuNet 640×640) + ~3,8 ms pro Gesicht (FaceMesh 192×192), gesamt ~22–43 ms bei 1–6 Gesichtern; Modellpaar gesamt 2,58 MB.

**Nicht gemessen:** NAS-CPU, Netzlaufwerke, 48-MP-HEIC, Speicherbedarf, RAW anderer Hersteller.

## Abhängigkeiten (über CC hinaus)

| Quelle | Wofür | Anmerkung |
|---|---|---|
| `vendor/craft` | alle Bildformate, RAW-Vorschauen, Metadaten | seit Oktober 2026 in Entwicklung, Version 0.1.0 ohne Release; verlangt Rust 1.95. Lizenztexte, `NOTICE` und die Fogra-Quellenangabe von `craft-cms` gehören in `THIRD-PARTY-NOTICES.txt` |
| `heic-rs` 0.1.4 | HEVC hinter `craft-heif` | jung und von einer Person gepflegt, darum `catch_unwind`, Größengrenzen und Tests mit kaputten Dateien. HEVC ist in manchen Ländern patentbehaftet |
| `image` 0.25, `zune-jpeg` 0.5, `tiff`, `image-webp` | JPEG, PNG, GIF, BMP, TIFF, WebP hinter `craft-image-codecs`; `image` schreibt auch die Thumbnails | wie im Prompt verlangt |
| `tract-onnx` 0.23.12 + gebündelte ONNX-Modelle (`YuNet`, `MediaPipe FaceMesh`, `MediaPipe Selfie Segmentation`) | lokale Zero-Click-Gesichts-, Landmark- und Motiv-Segmentierung (`face-detect`, A68, A86) | pures Rust ohne C++, ~3,04 MB gebündelt (`MIT` + `Apache-2.0`), Lizenztexte via `pnpm notices` in `THIRD-PARTY-NOTICES.txt` |

Gegenüber CC entfallen `zip`, `tar`, `sevenz-rust2`, `unrar-ng-sys`, `hayro`, `quick-xml` als direkte Abhängigkeit, `trash` und
die übrigen Archiv- und PDF-Crates.
