# Photo Commander

**English** · [Deutsch](README-de.md)

A photo viewer that shows the photos in your folders as a grid and opens them large. No import, no catalogue, no
editing: choose a folder and look. It only reads your photos and never writes into their folders.

![Photo Commander: the folder tree on the left, the photos as a grid, information about the selected photo on the right](site/img/library.webp)

It runs in two ways, with the same interface:

- as a **desktop app** for macOS, Windows and Linux,
- as a **server** in a container on a NAS (Docker, Unraid): you open it in the browser.

> **Status:** version 1.2.0. The desktop app has been used on macOS; the packages for Windows and Linux come from the build
> server and have not been tried by hand yet. The container image runs on amd64 and arm64 and has been
> tried on Unraid 7.4.1.

## What it does

- **Folders**: a tree on the left, breadcrumb, back and forward. “Include subfolders” (`R`) shows everything below a
  folder in one grid, up to 250,000 photos.
- **Grid**: thumbnails from 120 to 480 px, fitted or cropped, or justified rows (`J`) that show every photo in its own
  shape. Search by name and folder, filter by JPEG, RAW or others, sort by name, date taken, date changed or size.
- **Large view**: zoom up to 400 %, where 100 % means one photo pixel per screen pixel, pan, turn the view (the file stays
  as it is), film strip, slideshow, full screen.
- **Info panel**: camera, lens, exposure, date taken, size, colour space and a histogram.
- **Context menu**: right click, or a long press on a phone or tablet, on a photo, a folder or in the large view.
- **Keyboard**: every function works without a mouse, see [below](#keyboard).
- English and German, dark and light.

It has no ratings, albums, videos, maps, no export of photos and no deleting. RAW + JPEG pairs and Live Photos appear as
separate files, the film part of a Live Photo is left out.

## Installation

### Desktop

The packages are under [Releases](https://github.com/krocon/photo-commander/releases): macOS (`.dmg`, Apple Silicon and
Intel), Windows (`-setup.exe` or `.msi`), Linux (`.deb`, `.rpm`, `.AppImage`). The macOS app is signed and notarised by
Apple. The Windows packages are **not signed**: choose “More info” → “Run anyway”.

The first start shows the Pictures folder of your system. Another folder: `Ctrl/⌘ + O`. Your home folder as a whole cannot
be chosen, because the app keeps its settings and its cache below it; every folder inside it can.

### Docker

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -v /path/to/photos:/photos:ro \
  -v /path/to/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Then open `http://<server>:8080`. An example for Compose is [`docker/docker-compose.yml`](docker/docker-compose.yml), all
settings are in [`docs/server.md`](docs/server.md).

### Unraid

Apps tab → search for `photo-commander`. Step by step: [`docs/unraid.md`](docs/unraid.md).

Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or
sponsored by Lime Technology, Inc.

## Formats

| Format | Grid | Large view |
|---|---|---|
| JPEG, PNG, WebP, GIF, BMP, ICO | yes (GIF, WebP: the first frame) | the original, or a smaller copy for big photos |
| HEIC/HEIF, TIFF, JPEG XL, HDR, TGA, QOI, PBM, PGM, PPM, PAM, PFM | yes | converted to JPEG, at 100 % in full resolution |
| Photoshop: PSD, PSB | the merged image | the merged image |
| Camera RAW: DNG, CR2, CR3, CRW, NEF, NRW, ARW, SRF, SR2, RAF, ORF, RW2, RWL, PEF, SRW, MRW, ERF, MEF, 3FR, FFF, X3F | the preview in the file | the preview in the file, sharper from the sensor data |
| AVIF | no thumbnail, a placeholder | the original, if the browser or the system can show AVIF |

The limits:

- **RAW** files first show the JPEG preview the camera stored in them. If it is too small for the window or for 100 %, the
  app develops the sensor data and takes colours and brightness from that preview. This is for looking, not for editing:
  there is no noise reduction, sharpening or lens correction. If the sensor data cannot be read, or if the preview has
  another aspect ratio than the sensor, it stays at the preview. Checked with real photos so far: DNG of an iPhone, and ARW
  of a Sony ILCE-7RM4 (61 megapixels, about one second on a current Mac).
- **PSD and PSB** show the merged image Photoshop saves with the file. If it was switched off when saving, only a
  placeholder appears; layers are not calculated.
- Images with more than 8 bits per channel or with floating point values are shown in 8-bit sRGB, values above white are
  cut off.
- Files over 256 MB, over 100 megapixels or over 16,384 pixels on one side are not decoded: the grid shows a placeholder.
- SVG files are not listed.

## Keyboard

`Mod` is `⌘` on macOS and `Ctrl` elsewhere. `?` shows this list in the app.

| Where | Key | Function |
|---|---|---|
| Everywhere | `G` | grid |
| | `J` | justified rows or even tiles |
| | `L`, `D`, `Enter` | open the photo large |
| | `F`, `F11` | full screen |
| | `B`, `Mod + \` | folder tree on/off |
| | `I` | info panel on/off |
| | `Shift + F10`, menu key, right click, long press | context menu of the photo, the folder or the large view |
| | `Tab`, `Shift + Tab` | next / previous area |
| | `H`, `Mod + Shift + H` | hide all bars, show them again |
| | `/`, `Mod + F` | search |
| | `R` | include subfolders |
| | `Mod + O` | choose a folder |
| | `Mod + R` | read the folder again |
| | `Mod + K`, `Mod + Shift + P` | command palette |
| | `?`, `Mod + /` | list of shortcuts |
| | `Mod + ,` | settings |
| Photo | `Mod + S` | download the original (in the browser) |
| | `Mod + Shift + R`, `Mod + Shift + O` | show in the file manager, open with the default app (desktop app) |
| | `Mod + Shift + C` | copy the path |
| Folders | `Backspace`, `Alt + ↑` | one level up |
| | `Alt + ←`, `Alt + →` | back, forward |
| Tree | arrow keys, `Enter` | move, open and close, choose |
| Grid | arrow keys, `Home`, `End`, `Page ↑/↓` | move |
| | `Space`, `Enter` | open the photo or the folder |
| | digits | start the search (`2025`, `0472`) |
| | `Mod + +`, `Mod + -`, `Mod + 0` | bigger, smaller, normal thumbnails |
| | `Esc` | clear the search |
| Large view | `←`, `→` or `J`, `K` | previous, next photo |
| | `Home`, `End` | first, last photo |
| | `Z`, `1` | 100 % ⇄ fit |
| | `0` | fit |
| | `+`, `-` | zoom |
| | `Shift` + arrow keys, `W A S D`, zoomed in also the arrow keys alone | move the visible part |
| | `[`, `]` or `Shift + L`, `Shift + R` | turn left, right |
| | `T`, `Shift + T` | keep the bar visible, film strip on/off |
| | `P` | slideshow on/off |
| | `Space` | slideshow on/off (or next photo, see settings) |
| | `Esc`, `G` | back to the grid |

Letters are shortcuts, so typing a letter in the grid does not search; press `/` first. `Esc` goes back one step at a time:
dialog, zoom, full screen, large view, search. In a browser it leaves full screen first.

## Privacy

- **Your photos are only read.** The app does not change, move, rename or delete files and creates none in your photo
  folders.
- Settings and the cache live elsewhere. The cache holds lists of your photos and smaller copies of them, by default up to
  2 GB of thumbnails and 2 GB of large views. Limits and “clear cache” are in the settings.

  | System | Settings | Cache |
  |---|---|---|
  | macOS | `~/Library/Application Support/io.github.krocon.photocommander` | `~/Library/Caches/io.github.krocon.photocommander` |
  | Linux | `~/.config/io.github.krocon.photocommander` | `~/.cache/io.github.krocon.photocommander` |
  | Windows | `%APPDATA%\io.github.krocon.photocommander` | `%LOCALAPPDATA%\io.github.krocon.photocommander` |
  | Container | `/config` | `/config/cache` |

- “Export settings…” in the settings writes one JSON file with language, colours, view and your own shortcuts, “Import
  settings…” reads it on another computer or in another browser. It holds no folder, no path and no limit of the cache. You
  choose where the desktop app saves it, but it refuses a place inside the photo folder.
- No account, no telemetry, no update check.
- The server is meant for your own network. Without a password everybody who reaches it can see and download the photos:
  [`docs/server.md`](docs/server.md#access-and-security).

## Development

You need Node 22.22.3 or later, pnpm 10, Rust 1.95 or later and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) of your system.

```bash
pnpm install
pnpm tauri dev                       # the desktop app
pnpm check                           # everything the CI checks
docker build -t photo-commander .    # the server image
docker/smoke-test.sh photo-commander
```

Architecture: [`docs/architecture.md`](docs/architecture.md) (German). Releases: [`docs/release.md`](docs/release.md)
(German).

## Licence

MIT © 2026 Marc Kronberg, see [`LICENSE`](LICENSE). The image decoders come from
[craft-libs](https://github.com/storytold/craft-libs) (MIT OR Apache-2.0). This software is based in part on the work of the
Independent JPEG Group. All parts and their licences: [`THIRD-PARTY-NOTICES.txt`](THIRD-PARTY-NOTICES.txt).
