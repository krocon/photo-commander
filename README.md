# Photo Commander

**English** · [Deutsch](README-de.md)

A fast photo viewer and non-destructive photo manager that works directly on your folders: no import, no catalogue
database, and **strict original protection**. Original photo files are never modified, renamed or deleted — tags,
development variants and edits live in small, human-readable JSON sidecar files alongside your photos.

![Photo Commander: folder tree on the left, rated photo grid with colour labels in the middle, live RGB histogram, EXIF info and Edit button on the right](site/img/library.webp)

One Rust core, three ways to run it:

- as a **desktop app** for macOS, Windows and Linux,
- as a **server** in a container on a NAS (Docker, Unraid): open it in the browser (read-only by default),
- as an **MCP server** (`photo-commander-mcp`) for AI agents such as Claude Desktop, Antigravity or Cursor (read-only by
  default).

> **Status:** version 2.0.1. The desktop app has been used on macOS; the packages for Windows and Linux come from the build
> server and have not been tried by hand yet. The container image runs on amd64 and arm64 and has been
> tried on Unraid 7.4.1.

## What it does

- **Folders**: a tree on the left, breadcrumb, back and forward. “Include subfolders” (`R`) shows everything below a
  folder in one grid, up to 250,000 photos.
- **Grid & filtering**: thumbnails from 120 to 480 px, fitted or cropped, or justified rows (`J`) that show every photo
  in its own shape; stack or unstack development variants (`V`); multi-selection (`Mod + Click`, `Shift + Click`,
  `Mod + A`). Search by name and folder, filter by star rating, colour label, rejected status, edited state or format
  (JPEG, RAW, other), and sort by name, date taken, date changed, file size or rating.
- **Non-destructive tagging & variants**: rate photos (`0`–`5` stars), toggle colour labels (`6`–`9`: red, yellow,
  green, blue) and mark rejected shots (`X`). Tags are bundled in one `.photo-commander.json` per folder for fast
  single-read NAS browsing. Create unlimited numbered development variants (`<photo>.01.json`, `<photo>.02.json`, …)
  without duplicating or touching the original file.
- **Live WebGL2 editor & ordered action chain**: press `E` from the grid or large view to develop non-destructively at
  60 fps (WebGL2 with Canvas2D fallback, pixel-matched `≤ 1/255` to Rust export) inside a resizable 4-tab inspector
  (*Basic*, *Portrait*, *Retouch*, *Masks*). Includes white balance, exposure, brightness, contrast, highlights,
  shadows, whites, blacks, RGB tone curves, 3-way colour grading (Shadows / Midtones / Highlights), saturation,
  vibrance, monochrome channel mixer, 90° rotation, flip, crop & straighten (`C`), auto-headshot framing, series look
  matching, and sharpen. Every step stays in an ordered JSON action chain and can be toggled, adjusted, reordered or
  deleted mid-chain with full undo/redo, hold-to-peek (`\`), and split comparison (`|`). Linear `f32` RAW development
  preserves highlight headroom.
- **Local AI portrait retouching, masks & portrait bokeh**: bundled pure-Rust `tract-onnx` models (YuNet face
  detection, 468-landmark MediaPipe Face Mesh, subject segmentation — 100 % offline, zero cloud) power zero-click
  sclera-calibrated teeth whitening, frequency-separated skin smoothing, under-eye brightening, 5-zone wrinkle lifting,
  spot/blemish healing, stray-hair line healing, skin-tone evenness, eye/iris brightening, glasses glare reduction &
  catchlights, subtle diffeomorphic face contouring, one-click auto-masks (`face`, `skin`, `hair`, `subject`,
  `background`), generic vector SDF masks (`brush`, `polygon`, `radial`, `linear` with Oklab range gates), and optical
  portrait bokeh.
- **Culling, compare & batch develop**: local blink detection & eye-sharpness scoring, 1:1 eye zoom, side-by-side
  Compare view for 2–4 photos with synced pan/zoom, copy/paste edits (`Mod + Alt + C` / `Mod + Alt + V`), reusable JSON
  presets, and coordinate-free Smart Portrait batch profiles.
- **Multi-format export, watermarks & client proofing**: export single photos or batches (`Mod + E`) to JPEG, PNG
  (8/16-bit), WebP or TIFF (8/16-bit) with colour-space conversion (`sRGB`, `Display P3`, or original), reusable export
  profiles, output sharpening, pure-Rust text/logo watermarks, and optional EXIF preservation. Exporting strictly
  refuses to overwrite any original photo (`would_overwrite_original`); in a read-only server, exports stream straight
  to the browser as a single file or ZIP. The Docker/Unraid server also offers an optional isolated client proofing
  gallery (`PC_PROOFING=true`) with its own password and server-side watermark for client picks and comments.
- **Large view, info panel & searchable settings**: zoom up to 400 %, where 100 % means one photo pixel per screen
  pixel, pan, rotate, film strip, slideshow, full screen, EXIF metadata, collapsible live histogram, and a wide
  categorised settings dialog (`Mod + ,`) with live search.
- **MCP (AI agents)**: connect local or remote AI agents via `photo-commander-mcp` or the server's optional `/mcp`
  endpoint (14 tools & 3 resources, read-only by default), see [below](#mcp-ai-agents).
- **Context menu & keyboard**: right click or long press everywhere; every function works without a mouse, see
  [below](#keyboard). English and German, dark and light.

By design, it has no catalogue database, no deleting of original files (“rejected” is a non-destructive filter/export
flag), no videos and no maps. RAW + JPEG pairs and Live Photos appear as separate files; the film part of a Live Photo
is left out.

## Edit Panel & Portrait Studio

| Live WebGL2 Edit Panel (`E`) | Offline AI Portrait Studio (`Shift + P`) |
|---|---|
| ![Photo Commander live WebGL2 Edit Panel with Light sliders, 3-Way Colour Grading wheels, live RGB histogram and ordered Actions chain](site/img/edit-panel.webp) | ![Photo Commander Portrait Studio Pro mode with live Split Compare dividing original and retouched portrait right on the stage](site/img/portrait-studio.webp) |

| Original (untouched) | Portrait Studio + Optical Bokeh (100 % local) |
|---|---|
| ![Original unedited synthetic portrait before Photo Commander retouching](site/img/portrait/cafe-before.webp) | ![Retouched portrait exported by Photo Commander: healed blemishes, preserved skin pores, brightened eyes, sclera-calibrated teeth and optical f/1.4 bokeh](site/img/portrait/cafe-after.webp) |

| 468-Landmark FaceMesh Masks (`O`) | Light Theme & Context Menu |
|---|---|
| ![Photo Commander Masks tab with translucent red FaceMesh skin mask overlay excluding eyebrows, eyes and lips](site/img/masks-retouch.webp) | ![Photo Commander in light mode with rated grid and full right-click menu](site/img/light.webp) |

Try the interactive before/after slider on the [product page](https://krocon.de/products/photo-commander/#portrait).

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

## MCP (AI Agents)

`photo-commander-mcp` is a standalone Model Context Protocol (`2025-03-26`) server built directly on `pc_lib` (no Tauri
or WebKit). It lets AI agents such as **Claude Desktop**, **Antigravity** and **Cursor** list folders and photos,
inspect previews visually, read EXIF and edit chains — and, only when explicitly enabled with `--writable` (or
`PC_WRITABLE=true`), tag photos, edit action chains, create/delete development variants, apply presets and batch export.

```bash
pnpm mcp:build
src-tauri/target/release/photo-commander-mcp --roots "$HOME/Pictures"
```

It starts **read-only by default** (fail-closed) and enforces the exact same original-protection rules as the app. The
Docker/HTTP server can also expose the same MCP handler at `POST /mcp` when `PC_MCP_ENABLED=true`. Full tool reference,
client configs and workflow prompts: [`docs/mcp.md`](docs/mcp.md).

## Formats

| Format | Grid | Large view |
|---|---|---|
| JPEG, PNG, WebP, GIF, BMP, ICO | yes (GIF, WebP: the first frame) | the original, or a smaller copy for big photos |
| HEIC/HEIF, TIFF, JPEG XL, HDR, TGA, QOI, PBM, PGM, PPM, PAM, PFM | yes | converted to JPEG, at 100 % in full resolution |
| Photoshop: PSD, PSB | the merged image | the merged image |
| Camera RAW: DNG, CR2, CR3, CRW, NEF, NRW, ARW, SRF, SR2, RAF, ORF, RW2, RWL, PEF, SRW, MRW, ERF, MEF, 3FR, FFF, X3F | the preview in the file | the preview in the file, sharper from the sensor data |
| AVIF | no thumbnail, a placeholder | the original, if the browser or the system can show AVIF |

The limits:

- **RAW** files first show the JPEG preview the camera stored in them. If it is too small for the window, for 100 % or
  for editing/export, the app develops the sensor data in linear `f32` (preserving highlight headroom) and matches
  colours and brightness to the camera preview; there is no noise reduction or lens correction. If the sensor data
  cannot be read, or if the preview has another aspect ratio than the sensor, it stays at the preview. Checked with real
  photos so far: DNG of an iPhone, and ARW of a Sony ILCE-7RM4 (61 megapixels, about one second on a current Mac).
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
| | `V` | stack / unstack variants |
| | `L`, `D`, `Enter` | open the photo large |
| | `F`, `F11` | full screen |
| | `B`, `Mod + \` | folder tree on/off |
| | `I` | info panel on/off |
| | `Shift + F10`, menu key, right click, long press | context menu of the photo, the folder or the large view |
| | `Tab`, `Shift + Tab` | next / previous area |
| | `H`, `Mod + Shift + H` | hide all panels, show them again |
| | `/`, `Mod + F` | search |
| | `R` | include subfolders |
| | `Mod + O` | choose a folder |
| | `Mod + R` | read the folder again |
| | `Mod + K`, `Mod + Shift + P` | command palette |
| | `?`, `Mod + /` | list of shortcuts |
| | `Mod + ,` | settings |
| Tagging (grid & large view) | `0` | clear star rating |
| | `1`–`5` | rate 1–5 stars |
| | `6`, `7`, `8`, `9` | toggle colour label: red, yellow, green, blue |
| | `X` | toggle rejected |
| | `Shift + 0`–`9`, `Shift + X` | apply tag and advance to next photo |
| Photo, variants & export | `Mod + Shift + N` | new development (variant) |
| | `Mod + Alt + C`, `Mod + Alt + V` | copy edits, paste edits… (batch develop) |
| | `Mod + E` | export photos… |
| | `Mod + S` | download the original (in the browser) |
| | `Mod + Shift + R`, `Mod + Shift + O` | show in the file manager, open with the default app (desktop app) |
| | `Mod + Shift + C` | copy the path |
| Folders | `Backspace`, `Alt + ↑` | one level up |
| | `Alt + ←`, `Alt + →` | back, forward |
| Tree | arrow keys, `Home`, `End`, `Enter`, `Space` | move, open and close, choose |
| Grid | arrow keys, `Home`, `End`, `Page ↑/↓` | move |
| | `Space`, `Enter` | open the photo or the folder |
| | `Mod + Click`, `Shift + Click`, `Mod + Space` | toggle selection, range selection |
| | `Mod + A`, `Mod + D` | select all photos, clear selection |
| | `Mod + +`, `Mod + -`, `Mod + 0` | bigger, smaller, normal thumbnails |
| | `Esc` | clear selection, then clear search and filters |
| Large view | `←`, `→` or `J`, `K`, `Page ↑/↓` | previous, next photo |
| | `Home`, `End` | first, last photo |
| | `Z` | 100 % ⇄ fit |
| | `Mod + 0` | fit to window |
| | `+`, `-` | zoom |
| | `Shift` + arrow keys, `W A S D`, zoomed in also the arrow keys alone | move the visible part |
| | `[`, `]` or `Shift + L`, `Shift + R` | rotate left, right (view rotation; persistent `rotate` op while editing) |
| | `T`, `Shift + T` | keep the bar visible, film strip on/off |
| | `P` | slideshow on/off |
| | `Space` | slideshow on/off (or next photo, see settings) |
| | `Esc`, `G` | back to the grid |
| Editor (large view) | `E` | toggle editor panel |
| | `C` | crop & straighten (`Enter` apply, `Esc` cancel) |
| | `\`, `Shift + V` | compare before / after |
| | `\|`, `Y` | split before / after comparison |
| | `Mod + Z` | undo edit |
| | `Mod + Shift + Z`, `Mod + Y` | redo edit |

Letters and digits are shortcuts (`0`–`9` rate and label photos), so press `/` or `Mod + F` to search. `Esc` goes back
one step at a time: dialog, crop mode, zoom, full screen, large view, hidden panels, multi-selection, search and
filters. In a browser it leaves full screen first.

## Privacy

- **Original photo files are strictly read-only.** Photo Commander never modifies, moves, renames or deletes any
  original photo file. When you tag, edit, create variants or export (on desktop, or in the server / MCP only when
  explicitly unlocked with `PC_WRITABLE=true` / `--writable`), it only writes open JSON sidecars
  (`.photo-commander.json`, `<photo>.json`, `<photo>.<nn>.json`) or separate export files (default subfolder
  `jpg-out/`). On the server (`PC_WRITABLE=false` by default) and with Docker `:ro`, nothing is written into photo
  folders at all.
- Settings, saved presets (`presets/`) and the cache live elsewhere. The cache holds lists of your photos and smaller
  copies of them, by default up to 2 GB of thumbnails and 2 GB of large views. Limits and “clear cache” are in the
  settings.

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
pnpm mcp:build                       # the standalone MCP server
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
