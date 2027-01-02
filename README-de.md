# Photo Commander

[English](README.md) · **Deutsch**

Ein schneller Fotobetrachter und nicht-destruktiver Fotomanager direkt auf deinen Ordnern: ohne Import, ohne
Katalog-Datenbank und mit **absolutem Original-Schutz**. Original-Fotodateien werden niemals verändert, umbenannt oder
gelöscht – Bewertungen, Entwicklungs-Varianten und Bearbeitungen liegen in kompakten, menschenlesbaren
JSON-Seitendateien direkt neben deinen Fotos.

![Photo Commander: links der Ordnerbaum, in der Mitte das bewertete Foto-Raster mit Farblabels, rechts Live-RGB-Histogramm, EXIF-Infos und Bearbeiten-Button](site/img/library.webp)

Ein Rust-Kern, drei Einsatzarten:

- als **Desktop-App** für macOS, Windows und Linux,
- als **Server** in einem Container auf dem NAS (Docker, Unraid): Du öffnest ihn im Browser (standardmäßig Read-Only),
- als **MCP-Server** (`photo-commander-mcp`) für KI-Agenten wie Claude Desktop, Antigravity oder Cursor (standardmäßig
  Read-Only).

> **Stand:** Version 2.0.1. Die Desktop-App ist auf macOS erprobt; die Pakete für Windows und Linux entstehen auf dem
> Build-Server und wurden noch nicht von Hand ausprobiert. Das Container-Image läuft auf amd64 und arm64 und
> ist auf Unraid 7.4.1 ausprobiert.

## Was er kann

- **Ordner**: links ein Baum, dazu Breadcrumb, Zurück und Vor. „Unterordner einschließen“ (`R`) zeigt alles unter einem
  Ordner in einem Raster, bis zu 250 000 Fotos.
- **Raster & Filter**: Thumbnails von 120 bis 480 px, eingepasst oder ausgefüllt, oder im Blocksatz (`J`), der jedes
  Foto in seinem eigenen Format zeigt; Varianten stapeln oder einzeln zeigen (`V`); Mehrfachauswahl (`Mod + Klick`,
  `Umschalt + Klick`, `Mod + A`). Suche nach Name und Ordner, Filter nach Sternen, Farblabels, Lösch-Markierung,
  Bearbeitungsstatus oder Format (JPEG, RAW, Sonstige) sowie Sortierung nach Name, Aufnahmedatum, Änderungsdatum, Größe
  oder Bewertung.
- **Nicht-destruktives Tagging & Varianten**: Sterne vergeben (`0`–`5`), Farblabels umschalten (`6`–`9`: Rot, Gelb,
  Grün, Blau) und Bilder zum Löschen markieren (`X`). Tags liegen gebündelt in einer `.photo-commander.json` pro Ordner
  für schnelles Laden am NAS. Beliebig viele nummerierte Entwicklungs-Varianten (`<foto>.01.json`, `<foto>.02.json`, …)
  entstehen neben dem unveränderten Original.
- **Live-WebGL2-Editor & geordnete Aktionskette**: Taste `E` im Raster oder in der Großansicht öffnet den Editor mit
  60-fps-Vorschau (WebGL2 mit Canvas2D-Fallback, `≤ 1/255` Pixelparität zum Rust-Export) in einem anpassbaren
  4-Tab-Inspector (*Basis*, *Porträt*, *Retusche*, *Masken*). Enthält Weißabgleich, Belichtung, Helligkeit, Kontrast,
  Lichter, Tiefen, Weiß, Schwarz, RGB-Tonwertkurven, 3-Wege-Color-Grading (Tiefen / Mitten / Lichter), Sättigung,
  Dynamik, Schwarzweiß-Kanalmixer, 90°-Drehung, Spiegeln, Zuschnitt & Begradigen (`C`), Auto-Headshot-Framing,
  Serien-Look-Abgleich und Schärfen. Jeder Schritt steht in einer geordneten JSON-Aktionskette und lässt sich jederzeit
  ein-/ausschalten, anpassen, umsortieren oder mittendrin löschen – mit Undo/Redo, Original-Blick per Halten (`\`) und
  geteiltem Vergleich (`|`). Lineare `f32`-RAW-Entwicklung bewahrt Lichter-Reserve.
- **Lokale KI-Porträtretusche, Masken & Porträt-Bokeh**: Gebündelte reine Rust-`tract-onnx`-Modelle (YuNet
  Gesichtserkennung, 468-Punkt-FaceMesh, Motiv-Segmentierung – 100 % offline, ohne Cloud) bieten Zero-Click-Zahnaufhellung
  mit Sklera-Kalibrierung, frequenzgetrennte Hautglättung, Augenringe-Aufhellung, 5-Zonen-Faltenreduktion,
  Fleck-/Hautunreinheiten-Stempel, Haar-/Linienretusche, Hautton-Ausgleich, Augen-/Iris-Aufhellung,
  Brillenreflex-Reduktion & Catchlights, dezente Gesichtskonturen, Ein-Klick-Automasken (`face`, `skin`, `hair`,
  `subject`, `background`), Vektor-SDF-Masken (`brush`, `polygon`, `radial`, `linear` mit Oklab-Bereichsfilter) und
  optisches Porträt-Bokeh.
- **Culling, Vergleich & Batch-Entwicklung**: Lokale Blinzel- und Augenschärfe-Prüfung, 1:1-Augenzoom,
  Side-by-Side-Vergleich für 2–4 Fotos mit synchronem Zoom/Pan, Kopieren/Einfügen von Bearbeitungen (`Mod + Alt + C` /
  `Mod + Alt + V`), eigene JSON-Presets und koordinatenfreie Smart-Porträt-Batch-Profile.
- **Multi-Format-Export, Wasserzeichen & Kunden-Proofing**: Einzel- und Stapel-Export (`Mod + E`) nach JPEG, PNG
  (8/16 Bit), WebP oder TIFF (8/16 Bit) mit Farbraum-Konvertierung (`sRGB`, `Display P3` oder Original),
  wiederverwendbaren Export-Profilen, Ausgabeschärfung, reinen Rust-Text-/Logo-Wasserzeichen und optionalem EXIF-Erhalt.
  Originale lassen sich niemals überschreiben (`would_overwrite_original`); im Read-Only-Server lädt der Browser Exporte
  als Einzeldatei oder ZIP herunter. Der Docker-/Unraid-Server bietet zudem eine isolierte Kunden-Proofing-Galerie
  (`PC_PROOFING=true`) mit eigenem Passwort und serverseitigem Wasserzeichen für Kundenauswahl und Kommentare.
- **Großansicht, Info-Panel & durchsuchbare Einstellungen**: Zoom bis 400 %, wobei 100 % ein Fotopixel je
  Bildschirmpixel bedeutet, Verschieben, Drehen, Filmstreifen, Diashow, Vollbild, EXIF-Metadaten, einklappbares
  Live-Histogramm und ein breiter, kategorisierter Einstellungsdialog (`Mod + ,`) mit Live-Suche.
- **MCP (KI-Agenten)**: Lokale und entfernte KI-Agenten über `photo-commander-mcp` oder die optionale `/mcp`-Route des
  Servers anbinden (14 Tools & 3 Ressourcen, standardmäßig Read-Only), siehe [unten](#mcp-ki-agenten).
- **Kontextmenü & Tastatur**: Rechtsklick oder langes Drücken überall; jede Funktion geht ohne Maus, siehe
  [unten](#tastatur). Deutsch und Englisch, dunkel und hell.

Bewusst nicht enthalten sind eine Katalog-Datenbank, das Löschen von Originaldateien („zum Löschen“ ist eine reine
Filter-/Export-Markierung), Videos und Karten. RAW+JPEG-Paare und Live Photos erscheinen als einzelne Dateien, der
Film-Teil eines Live Photos wird weggelassen.

## Edit-Panel & Porträt-Studio

| Live-WebGL2-Edit-Panel (`E`) | Lokales KI-Porträt-Studio (`Umschalt + P`) |
|---|---|
| ![Photo Commander Live-WebGL2-Edit-Panel mit Licht-Reglern, 3-Wege-Color-Grading-Farbrädern, Live-Histogramm und geordneter Aktionskette](site/img/edit-panel.webp) | ![Photo Commander Porträt-Studio im Profi-Modus mit aktivem Split-Vergleich direkt auf dem Foto](site/img/portrait-studio.webp) |

| Original (unverändert) | Porträt-Studio + Optisches Bokeh (100 % lokal) |
|---|---|
| ![Unbearbeitetes synthetisches Original-Porträt vor der Retusche in Photo Commander](site/img/portrait/cafe-before.webp) | ![Retuschiertes Porträt aus Photo Commander: geheilte Hautunreinheiten, erhaltene Poren, aufgehellte Augen, Sklera-kalibrierte Zähne und optisches f/1.4-Bokeh](site/img/portrait/cafe-after.webp) |

| 468-Punkt-FaceMesh-Masken (`O`) | Helles Schema & Kontextmenü |
|---|---|
| ![Photo Commander Masken-Tab mit rotem FaceMesh-Hautmasken-Overlay unter Aussparung von Brauen, Augen und Lippen](site/img/masks-retouch.webp) | ![Photo Commander im hellen Farbschema mit bewertetem Raster und vollständigem Kontextmenü](site/img/light.webp) |

Den interaktiven Vorher-/Nachher-Slider findest du auf der [Produktseite](https://krocon.de/products/photo-commander/#portrait).

## Installation

### Desktop

Die Pakete liegen unter [Releases](https://github.com/krocon/photo-commander/releases): macOS (`.dmg`, Apple Silicon und
Intel), Windows (`-setup.exe` oder `.msi`), Linux (`.deb`, `.rpm`, `.AppImage`). Die macOS-App ist signiert und von Apple
notarisiert. Die Windows-Pakete sind **nicht signiert**: „Weitere Informationen“ → „Trotzdem ausführen“ wählen.

Beim ersten Start erscheint der Bilder-Ordner des Systems. Ein anderer Ordner: `Strg/⌘ + O`. Der Home-Ordner als Ganzes lässt
sich nicht wählen, weil Einstellungen und Cache der App darunter liegen; jeder Ordner darin geht.

### Docker

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -v /pfad/zu/fotos:/photos:ro \
  -v /pfad/zu/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Dann `http://<server>:8080` öffnen. Ein Beispiel für Compose ist
[`docker/docker-compose.yml`](docker/docker-compose.yml), alle Einstellungen stehen in
[`docs/server-de.md`](docs/server-de.md).

### Unraid

Tab Apps → nach `photo-commander` suchen. Schritt für Schritt: [`docs/unraid-de.md`](docs/unraid-de.md).

Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or
sponsored by Lime Technology, Inc.

## MCP (KI-Agenten)

`photo-commander-mcp` ist ein eigenständiger Server für das Model Context Protocol (`2025-03-26`) direkt auf `pc_lib`
(ohne Tauri oder WebKit). KI-Agenten wie **Claude Desktop**, **Antigravity** oder **Cursor** können damit Ordner und
Fotos auflisten, Vorschauen visuell auswerten, EXIF und Aktionsketten lesen – und erst nach ausdrücklicher Freigabe mit
`--writable` (bzw. `PC_WRITABLE=true`) Fotos taggen, Aktionsketten bearbeiten, Entwicklungs-Varianten anlegen/löschen,
Presets anwenden und im Stapel exportieren.

```bash
pnpm mcp:build
src-tauri/target/release/photo-commander-mcp --roots "$HOME/Pictures"
```

Der Server startet **standardmäßig schreibgeschützt** (Fail Closed) und garantiert denselben Original-Schutz wie die
App. Im Docker-/HTTP-Server lässt sich derselbe MCP-Handler optional per `PC_MCP_ENABLED=true` unter `POST /mcp`
zuschalten. Vollständige Tool-Referenz, Client-Konfigurationen und Beispiel-Prompts: [`docs/mcp-de.md`](docs/mcp-de.md).

## Formate

| Format | Raster | Großansicht |
|---|---|---|
| JPEG, PNG, WebP, GIF, BMP, ICO | ja (GIF, WebP: erstes Bild) | das Original, bei großen Fotos eine kleinere Kopie |
| HEIC/HEIF, TIFF, JPEG XL, HDR, TGA, QOI, PBM, PGM, PPM, PAM, PFM | ja | in JPEG umgewandelt, bei 100 % in voller Auflösung |
| Photoshop: PSD, PSB | das Gesamtbild | das Gesamtbild |
| Kamera-RAW: DNG, CR2, CR3, CRW, NEF, NRW, ARW, SRF, SR2, RAF, ORF, RW2, RWL, PEF, SRW, MRW, ERF, MEF, 3FR, FFF, X3F | die Vorschau in der Datei | die Vorschau in der Datei, schärfer aus den Sensordaten |
| AVIF | kein Thumbnail, ein Platzhalter | das Original, wenn Browser oder System AVIF anzeigen können |

Die Grenzen:

- **RAW**-Dateien zeigen zuerst die JPEG-Vorschau, die die Kamera darin abgelegt hat. Ist sie zu klein für das Fenster,
  für 100 % oder für Bearbeitung/Export, entwickelt die App die Sensordaten in linearem `f32` (mit Lichter-Reserve) und
  gleicht Farben und Helligkeit an die Kamera-Vorschau an; Entrauschen und Objektivkorrektur gibt es nicht. Lassen sich
  die Sensordaten nicht lesen oder hat die Vorschau ein anderes Seitenverhältnis als der Sensor, bleibt es bei der
  Vorschau. Mit echten Fotos geprüft sind bisher DNG vom iPhone und ARW der Sony ILCE-7RM4 (61 Megapixel, auf einem
  aktuellen Mac rund eine Sekunde).
- **PSD und PSB** zeigen das Gesamtbild, das Photoshop mitspeichert. War das beim Speichern abgeschaltet, erscheint nur ein
  Platzhalter; Ebenen werden nicht berechnet.
- Bilder mit mehr als 8 Bit je Kanal oder mit Gleitkommawerten erscheinen in 8 Bit sRGB, Werte über Weiß werden
  abgeschnitten.
- Dateien über 256 MB, über 100 Megapixel oder über 16 384 Pixel an einer Seite werden nicht dekodiert: Das Raster zeigt einen
  Platzhalter.
- SVG-Dateien werden nicht aufgelistet.

## Tastatur

`Mod` ist `⌘` auf macOS und `Strg` sonst. `?` zeigt diese Liste in der App.

| Wo | Taste | Funktion |
|---|---|---|
| Überall | `G` | Raster |
| | `J` | Blocksatz oder gleiche Kacheln |
| | `V` | Varianten stapeln / einzeln zeigen |
| | `L`, `D`, `Enter` | Foto groß öffnen |
| | `F`, `F11` | Vollbild |
| | `B`, `Mod + \` | Ordnerbaum ein/aus |
| | `I` | Info-Panel ein/aus |
| | `Umschalt + F10`, Menütaste, Rechtsklick, langes Drücken | Kontextmenü zum Foto, zum Ordner oder zur Großansicht |
| | `Tab`, `Umschalt + Tab` | nächster / voriger Bereich |
| | `H`, `Mod + Umschalt + H` | alle Leisten ausblenden, wieder einblenden |
| | `/`, `Mod + F` | Suche |
| | `R` | Unterordner einschließen |
| | `Mod + O` | Ordner wählen |
| | `Mod + R` | Ordner neu lesen |
| | `Mod + K`, `Mod + Umschalt + P` | Befehlspalette |
| | `?`, `Mod + /` | Liste der Kürzel |
| | `Mod + ,` | Einstellungen |
| Tagging (Raster & Großansicht) | `0` | Sterne entfernen |
| | `1`–`5` | 1–5 Sterne vergeben |
| | `6`, `7`, `8`, `9` | Farblabel umschalten: Rot, Gelb, Grün, Blau |
| | `X` | „Zum Löschen“ umschalten |
| | `Umschalt + 0`–`9`, `Umschalt + X` | Tag setzen und direkt zum nächsten Foto |
| Foto, Varianten & Export | `Mod + Umschalt + N` | neue Entwicklung (Variante) anlegen |
| | `Mod + Alt + C`, `Mod + Alt + V` | Bearbeitungen kopieren, einfügen … (Batch-Entwicklung) |
| | `Mod + E` | Fotos exportieren … |
| | `Mod + S` | Original herunterladen (im Browser) |
| | `Mod + Umschalt + R`, `Mod + Umschalt + O` | im Dateimanager zeigen, mit der Standard-App öffnen (Desktop-App) |
| | `Mod + Umschalt + C` | Pfad kopieren |
| Ordner | `Rücktaste`, `Alt + ↑` | eine Ebene höher |
| | `Alt + ←`, `Alt + →` | zurück, vor |
| Baum | Pfeiltasten, `Pos1`, `Ende`, `Enter`, `Leertaste` | bewegen, auf- und zuklappen, wählen |
| Raster | Pfeiltasten, `Pos1`, `Ende`, `Bild ↑/↓` | bewegen |
| | `Leertaste`, `Enter` | Foto oder Ordner öffnen |
| | `Mod + Klick`, `Umschalt + Klick`, `Mod + Leertaste` | Auswahl umschalten, Bereich auswählen |
| | `Mod + A`, `Mod + D` | alle Fotos auswählen, Auswahl aufheben |
| | `Mod + +`, `Mod + -`, `Mod + 0` | größere, kleinere, normale Thumbnails |
| | `Esc` | Auswahl aufheben, danach Suche & Filter leeren |
| Großansicht | `←`, `→` oder `J`, `K`, `Bild ↑/↓` | voriges, nächstes Foto |
| | `Pos1`, `Ende` | erstes, letztes Foto |
| | `Z` | 100 % ⇄ Einpassen |
| | `Mod + 0` | ins Fenster einpassen |
| | `+`, `-` | Zoom |
| | `Umschalt` + Pfeiltasten, `W A S D`, bei Zoom auch die Pfeiltasten allein | Ausschnitt verschieben |
| | `[`, `]` oder `Umschalt + L`, `Umschalt + R` | links, rechts drehen (Ansicht; im Editor als persistente `rotate`-Op) |
| | `T`, `Umschalt + T` | Leiste sichtbar halten, Filmstreifen ein/aus |
| | `P` | Diashow ein/aus |
| | `Leertaste` | Diashow ein/aus (oder nächstes Foto, siehe Einstellungen) |
| | `Esc`, `G` | zurück zum Raster |
| Editor (Großansicht) | `E` | Editor-Panel ein/aus |
| | `C` | Zuschnitt & Begradigen (`Enter` übernehmen, `Esc` abbrechen) |
| | `\`, `Umschalt + V` | Vorher / Nachher vergleichen |
| | `\|`, `Y` | geteilter Vorher-/Nachher-Vergleich |
| | `Mod + Z` | Bearbeitung rückgängig |
| | `Mod + Umschalt + Z`, `Mod + Y` | Bearbeitung wiederholen |

Buchstaben und Ziffern sind Kürzel (`0`–`9` bewerten und färben Fotos); die Suche startet mit `/` oder `Mod + F`. `Esc`
geht schrittweise zurück: Dialog, Zuschnitt-Modus, Zoom, Vollbild, Großansicht, ausgeblendete Leisten, Mehrfachauswahl,
Suche und Filter. Im Browser verlässt es zuerst das Vollbild.

## Datenschutz

- **Original-Fotodateien werden streng nur gelesen.** Photo Commander ändert, verschiebt, benennt und löscht niemals
  eine Originaldatei. Erst wenn du taggst, bearbeitest, Varianten anlegst oder exportierst (auf dem Desktop oder im
  Server/MCP nach ausdrücklicher Freigabe per `PC_WRITABLE=true` / `--writable`), schreibt er offene JSON-Seitendateien
  (`.photo-commander.json`, `<foto>.json`, `<foto>.<nn>.json`) oder getrennte Exportdateien (Standard-Unterordner
  `jpg-out/`). Im Server (`PC_WRITABLE=false` ab Werk) und mit Docker `:ro` wird gar nichts in Foto-Ordner geschrieben.
- Einstellungen, gespeicherte Presets (`presets/`) und der Cache liegen woanders. Der Cache enthält Listen deiner Fotos
  und kleinere Kopien davon, ab Werk bis zu 2 GB Thumbnails und 2 GB große Ansichten. Grenzen und „Cache leeren“ stehen
  in den Einstellungen.

  | System | Einstellungen | Cache |
  |---|---|---|
  | macOS | `~/Library/Application Support/io.github.krocon.photocommander` | `~/Library/Caches/io.github.krocon.photocommander` |
  | Linux | `~/.config/io.github.krocon.photocommander` | `~/.cache/io.github.krocon.photocommander` |
  | Windows | `%APPDATA%\io.github.krocon.photocommander` | `%LOCALAPPDATA%\io.github.krocon.photocommander` |
  | Container | `/config` | `/config/cache` |

- „Einstellungen exportieren …“ in den Einstellungen schreibt eine JSON-Datei mit Sprache, Farben, Ansicht und deinen
  eigenen Kürzeln, „Einstellungen importieren …“ liest sie auf einem anderen Rechner oder in einem anderen Browser ein. Darin
  stehen kein Ordner, kein Pfad und keine Grenze des Caches. Wohin die Desktop-App sie speichert, bestimmst du; einen Ort im
  Foto-Ordner lehnt sie ab.
- Kein Konto, keine Telemetrie, keine Suche nach Updates.
- Der Server ist für das eigene Netz gedacht. Ohne Passwort kann jeder, der ihn erreicht, die Fotos sehen und herunterladen:
  [`docs/server-de.md`](docs/server-de.md#zugang-und-sicherheit).

## Entwicklung

Du brauchst Node ab 22.22.3, pnpm 10, Rust ab 1.95 und die
[Tauri-Voraussetzungen](https://v2.tauri.app/start/prerequisites/) deines Systems.

```bash
pnpm install
pnpm tauri dev                       # die Desktop-App
pnpm mcp:build                       # der eigenständige MCP-Server
pnpm check                           # alles, was auch die CI prüft
docker build -t photo-commander .    # das Server-Image
docker/smoke-test.sh photo-commander
```

Architektur: [`docs/architecture.md`](docs/architecture.md). Releases: [`docs/release.md`](docs/release.md).

## Lizenz

MIT © 2026 Marc Kronberg, siehe [`LICENSE`](LICENSE). Die Bild-Decoder stammen aus
[craft-libs](https://github.com/storytold/craft-libs) (MIT OR Apache-2.0). Diese Software beruht teilweise auf der Arbeit der
Independent JPEG Group. Alle Bestandteile und ihre Lizenzen: [`THIRD-PARTY-NOTICES.txt`](THIRD-PARTY-NOTICES.txt).
