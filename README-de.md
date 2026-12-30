# Photo Commander

[English](README.md) · **Deutsch**

Ein Fotobetrachter, der die Fotos in deinen Ordnern als Raster zeigt und groß öffnet. Ohne Import, ohne Katalog, ohne
Bearbeitung: Ordner wählen und ansehen. Er liest deine Fotos nur und schreibt nie in ihre Ordner.

![Photo Commander: links der Ordnerbaum, in der Mitte die Fotos als Raster, rechts die Infos zum gewählten Foto](site/img/library.webp)

Es gibt ihn in zwei Formen mit derselben Oberfläche:

- als **Desktop-App** für macOS, Windows und Linux,
- als **Server** in einem Container auf dem NAS (Docker, Unraid): Du öffnest ihn im Browser.

> **Stand:** Version 1.1.0. Die Desktop-App ist auf macOS erprobt; die Pakete für Windows und Linux entstehen auf dem
> Build-Server und wurden noch nicht von Hand ausprobiert. Das Container-Image läuft auf amd64 und arm64 und
> ist auf Unraid 7.4.1 ausprobiert.

## Was er kann

- **Ordner**: links ein Baum, dazu Breadcrumb, Zurück und Vor. „Unterordner einschließen“ (`R`) zeigt alles unter einem
  Ordner in einem Raster, bis zu 250 000 Fotos.
- **Raster**: Thumbnails von 120 bis 480 px, eingepasst oder ausgefüllt, oder im Blocksatz (`J`), der jedes Foto in
  seinem eigenen Format zeigt. Suche nach Name und Ordner, Filter nach JPEG, RAW oder Sonstigen, Sortierung nach Name,
  Aufnahmedatum, Änderungsdatum oder Größe.
- **Großansicht**: Zoom bis 400 %, wobei 100 % ein Fotopixel je Bildschirmpixel bedeutet, Verschieben, Drehen der Ansicht
  (die Datei bleibt, wie sie ist), Filmstreifen, Diashow, Vollbild.
- **Info-Panel**: Kamera, Objektiv, Belichtung, Aufnahmedatum, Größe, Farbraum und ein Histogramm.
- **Kontextmenü**: Rechtsklick, auf Handy und Tablet langes Drücken, auf ein Foto, einen Ordner oder in der Großansicht.
- **Tastatur**: Jede Funktion geht ohne Maus, siehe [unten](#tastatur).
- Deutsch und Englisch, dunkel und hell.

Bewertungen, Alben, Videos, Karten, einen Export von Fotos und Löschen gibt es nicht. RAW+JPEG-Paare und Live Photos
erscheinen als einzelne Dateien, der Film-Teil eines Live Photos wird weggelassen.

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

## Formate

| Format | Raster | Großansicht |
|---|---|---|
| JPEG, PNG, WebP, GIF, BMP, ICO | ja (GIF, WebP: erstes Bild) | das Original, bei großen Fotos eine kleinere Kopie |
| HEIC/HEIF, TIFF, JPEG XL, HDR, TGA, QOI, PBM, PGM, PPM, PAM, PFM | ja | in JPEG umgewandelt, bei 100 % in voller Auflösung |
| Photoshop: PSD, PSB | das Gesamtbild | das Gesamtbild |
| Kamera-RAW: DNG, CR2, CR3, CRW, NEF, NRW, ARW, SRF, SR2, RAF, ORF, RW2, RWL, PEF, SRW, MRW, ERF, MEF, 3FR, FFF, X3F | die Vorschau in der Datei | die Vorschau in der Datei, schärfer aus den Sensordaten |
| AVIF | kein Thumbnail, ein Platzhalter | das Original, wenn Browser oder System AVIF anzeigen können |

Die Grenzen:

- **RAW**-Dateien zeigen zuerst die JPEG-Vorschau, die die Kamera darin abgelegt hat. Ist sie zu klein für das Fenster oder
  für 100 %, entwickelt die App die Sensordaten und übernimmt Farben und Helligkeit von dieser Vorschau. Das ist zum
  Anschauen gedacht, nicht zum Bearbeiten: ohne Entrauschen, Schärfen und Objektivkorrektur. Lassen sich die Sensordaten
  nicht lesen oder hat die Vorschau ein anderes Seitenverhältnis als der Sensor, bleibt es bei der Vorschau. Mit echten
  Fotos geprüft sind bisher DNG vom iPhone und ARW der Sony ILCE-7RM4 (61 Megapixel, auf einem aktuellen Mac rund eine
  Sekunde).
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
| Foto | `Mod + S` | Original herunterladen (im Browser) |
| | `Mod + Umschalt + R`, `Mod + Umschalt + O` | im Dateimanager zeigen, mit der Standard-App öffnen (Desktop-App) |
| | `Mod + Umschalt + C` | Pfad kopieren |
| Ordner | `Rücktaste`, `Alt + ↑` | eine Ebene höher |
| | `Alt + ←`, `Alt + →` | zurück, vor |
| Baum | Pfeiltasten, `Enter` | bewegen, auf- und zuklappen, wählen |
| Raster | Pfeiltasten, `Pos1`, `Ende`, `Bild ↑/↓` | bewegen |
| | `Leertaste`, `Enter` | Foto oder Ordner öffnen |
| | Ziffern | beginnen die Suche (`2025`, `0472`) |
| | `Mod + +`, `Mod + -`, `Mod + 0` | größere, kleinere, normale Thumbnails |
| | `Esc` | Suche leeren |
| Großansicht | `←`, `→` oder `J`, `K` | voriges, nächstes Foto |
| | `Pos1`, `Ende` | erstes, letztes Foto |
| | `Z`, `1` | 100 % ⇄ Einpassen |
| | `0` | Einpassen |
| | `+`, `-` | Zoom |
| | `Umschalt` + Pfeiltasten, `W A S D`, bei Zoom auch die Pfeiltasten allein | Ausschnitt verschieben |
| | `[`, `]` oder `Umschalt + L`, `Umschalt + R` | links, rechts drehen |
| | `T`, `Umschalt + T` | Leiste sichtbar halten, Filmstreifen ein/aus |
| | `P` | Diashow ein/aus |
| | `Leertaste` | Diashow ein/aus (oder nächstes Foto, siehe Einstellungen) |
| | `Esc`, `G` | zurück zum Raster |

Buchstaben sind Kürzel, darum sucht ein getippter Buchstabe im Raster nicht; drücke vorher `/`. `Esc` geht schrittweise
zurück: Dialog, Zoom, Vollbild, Großansicht, Suche. Im Browser verlässt es zuerst das Vollbild.

## Datenschutz

- **Deine Fotos werden nur gelesen.** Die App ändert, verschiebt, benennt und löscht keine Dateien und legt in deinen
  Foto-Ordnern keine an.
- Einstellungen und Cache liegen woanders. Der Cache enthält Listen deiner Fotos und kleinere Kopien davon, ab Werk bis zu
  2 GB Thumbnails und 2 GB große Ansichten. Grenzen und „Cache leeren“ stehen in den Einstellungen.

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
pnpm check                           # alles, was auch die CI prüft
docker build -t photo-commander .    # das Server-Image
docker/smoke-test.sh photo-commander
```

Architektur: [`docs/architecture.md`](docs/architecture.md). Releases: [`docs/release.md`](docs/release.md).

## Lizenz

MIT © 2026 Marc Kronberg, siehe [`LICENSE`](LICENSE). Die Bild-Decoder stammen aus
[craft-libs](https://github.com/storytold/craft-libs) (MIT OR Apache-2.0). Diese Software beruht teilweise auf der Arbeit der
Independent JPEG Group. Alle Bestandteile und ihre Lizenzen: [`THIRD-PARTY-NOTICES.txt`](THIRD-PARTY-NOTICES.txt).
