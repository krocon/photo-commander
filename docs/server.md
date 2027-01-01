# Photo Commander as a server

**English** · [Deutsch](server-de.md)

For a NAS or a home server: Photo Commander runs in a container and you open it in the browser, on the PC or on the tablet.
One container, one process, the same interface as the desktop app. Unraid step by step: [`unraid.md`](unraid.md).

The image is `ghcr.io/krocon/photo-commander` (amd64 and arm64). To build it yourself in the repository:
`docker build -t ghcr.io/krocon/photo-commander:latest .`

## Quick start

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -v /path/to/photos:/photos:ro \
  -v /path/to/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Then open `http://<server>:8080`. With Compose: [`docker/docker-compose.yml`](../docker/docker-compose.yml).

## Folders

| In the container | Content | Access |
|---|---|---|
| `/photos` | your photos; map further folders **below** it, e.g. `/photos/scans` | read-only (`:ro`) by default; mount read-write only when enabling `PC_WRITABLE=true` for JSON sidecars (original photos are never modified) |
| `/config` | `settings.json`, optional `keymap.json`, `presets/`, `export-profiles/`, and (when enabled) `proofing/` | writable; **map it**, or it is gone with the container |
| `/config/cache` | folder lists, thumbnails (up to 2 GB), scaled photos (up to 2 GB) | may be deleted at any time |

- The container starts as root only to hand `/config` to the user `PUID:PGID`. Then it gives up root for good (`setpriv`, no
  new privileges) and needs no additional capabilities. Started with `--user`, it runs as that user right away; `/config` must
  belong to that user then.
- If the folder behind `/config` belongs to somebody else, the start hands it over **with everything in it**
  (`chown -R`). Map a folder of its own there, never one with other data.
- `PUID:PGID` must be able to read the photos.
- Settings and cache must not lie inside a photo folder, nor the other way round. The container does not start then.

## Settings (environment variables)

| Variable | Default in the image | Meaning |
|---|---|---|
| `PUID`, `PGID` | `99`, `100` | user and group of the server (Unraid: `nobody:users`; desktop Linux mostly `1000`, `1000`) |
| `UMASK` | `022` | permissions of new files in `/config` |
| `PC_PASSWORD` | – | if set, the browser asks for it (any user name) |
| `PC_ALLOWED_HOSTS` | – | further host names the server answers to, separated by commas, e.g. `photos.example.com`; `*` switches the check off |
| `PC_WRITABLE` | `false` | allow writing JSON sidecars (`.photo-commander.json`, `<photo>.json`) under `/photos` (`true`/`false`/`1`/`0`); requires a writable mount for `/photos`. Original photos remain strictly immutable |
| `PC_MCP_ENABLED` | `false` | expose the Streamable HTTP MCP endpoint on `POST /mcp` (`true`/`false`/`1`/`0`, see [`mcp.md`](mcp.md)) |
| `PC_PROOFING` | `false` | enable the isolated client proofing gallery under `/proofing` (`true`/`false`/`1`/`0`). When `false`, `/proofing` and `/api/proofing/*` return `404` |
| `PC_PROOFING_PASSWORD` | – | **required** whenever `PC_PROOFING=true` (fail-closed: container refuses to start if empty). Separate HTTP Basic Auth password for clients on `/proofing` |
| `PC_PROOFING_WATERMARK` | – | optional watermark text (up to 80 chars, e.g. `PREVIEW · Studio`) rendered server-side onto proofing previews |
| `PC_PROOFING_ROOTS` | `PC_PHOTOS_ROOTS` | optional `:`-separated subset of folders below `PC_PHOTOS_ROOTS` visible in client proofing |
| `PC_PHOTOS_ROOTS` | `/photos` | the photo folders, several separated by `:` |
| `PC_CONFIG_DIR` | `/config` | settings |
| `PC_CACHE_DIR` | `/config/cache` | cache |
| `PC_PORT`, `PC_BIND` | `8080`, `0.0.0.0` | port and address inside the container; the port of the host is set by `-p` |
| `PC_WEB_DIR` | `/app/web` | the built interface |

A wrong value ends the start with a message in the log (`docker logs photo-commander`).

The limits of the cache (1 to 100 GB each for thumbnails and scaled photos) are in the settings dialog and apply to all
devices. Language, colours, thumbnail size and sorting are kept in the browser, so every device has its own. To take them
to another browser, use “Export settings…” and “Import settings…” in the settings dialog: the browser downloads and reads the
file, the server stores nothing. The limits of the cache are not in the file. Your own shortcuts are, but an import in the
browser leaves those of the server alone; change them in `/config/keymap.json`.

**Memory**: image decoding is limited to about 768 MB at a time, plus at most 256 MB for the files being read. A single very
large photo may need more. Allow about 1.5 GB for the container. How fast a NAS processor is with a big folder has not
been measured yet.

## Access and security

The server is meant for **your own network**. Without `PC_PASSWORD` everybody who reaches it can see and download every
photo below `/photos`. Map only folders you want to show.

Always on:

- **Read-only by default (`PC_WRITABLE=false`)**: write commands return `403` unless you explicitly enable `PC_WRITABLE=true` and mount `/photos` writable. Even when enabled, original photo files are never modified, renamed or deleted — only JSON sidecar files are written. With `:ro` Docker enforces read-only at the OS level as well.
- **Only photos**: the server hands out photos it has listed, by an id, never by a path. Folders outside `/photos` cannot be
  opened. Links to folders are not followed, links to files only if the target lies inside `/photos`.
- **Host names** (against DNS rebinding): the server answers to IP addresses, `localhost`, names without a dot (`tower`),
  `*.local`, `*.lan`, `*.home`, `*.home.arpa`, `*.internal` and the names in `PC_ALLOWED_HOSTS`. Any other name gets `403`
  with a note which name is missing.
- **Foreign web pages** cannot send commands to the server or embed your photos.
- No file names in the log.

**Password**: `PC_PASSWORD` protects everything except `GET /api/health`. The browser sends it with every request, so use it
outside your own network only over HTTPS. There is no lock-out after wrong attempts: choose a long, random password. There are
no user accounts, the password is the same for everybody.

**HTTPS and access from outside**: the server itself speaks only HTTP. Put a reverse proxy in front of it, e.g. Nginx Proxy
Manager:

1. Create a proxy host: domain `photos.example.com`, scheme `http`, IP of the server, port `8080`.
2. Request a certificate and switch on “Force SSL”.
3. Give the container `PC_ALLOWED_HOSTS=photos.example.com` and `PC_PASSWORD`.

The proxy must pass on the `Host` header. A sub-path (`https://example.com/photos/`) is not supported.

### Client proofing (`PC_PROOFING`)

When you want clients to pick favorites and leave short comments directly on your NAS without exposing your full photo
library or editor, enable the isolated proofing mode:

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -e PC_PASSWORD="your-photographer-password" \
  -e PC_PROOFING=true \
  -e PC_PROOFING_PASSWORD="separate-client-password" \
  -e PC_PROOFING_WATERMARK="PREVIEW · Studio" \
  -e PC_PROOFING_ROOTS="/photos/Client-Shoot-2026" \
  -v /path/to/photos:/photos:ro \
  -v /path/to/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Security guarantees (`A88`):

- **Off by default**: with `PC_PROOFING=false`, `/proofing` and `/api/proofing/*` return `404`.
- **Fail-closed password**: setting `PC_PROOFING=true` without `PC_PROOFING_PASSWORD` aborts startup.
- **Strict credential & route isolation**: proofing uses a separate HTTP Basic Auth realm (`Photo Commander Proofing`)
  and `PC_PROOFING_PASSWORD`. Client credentials are rejected (`401`/`403`) on `/api/*`, `/photo/*`, `/download/*`,
  and `/mcp`.
- **Preview-only & no originals**: clients only receive scaled previews (≤ 1600 px, EXIF stripped, optional
  `PC_PROOFING_WATERMARK` burned in) — never original files, never the editor, and never file paths.
- **Zero writes to `/photos`**: client favorites, star ratings and comments (≤ 500 chars) are stored atomically in
  `/config/proofing/<galleryId>.json`. Your `/photos` share can remain mounted read-only (`:ro`), and you can filter by
  client favorites directly in the main Photo Commander toolbar.

## Different in the browser

| Desktop | Browser |
|---|---|
| choose any folder in the dialog of the system | a list of the folders below `/photos` |
| “Open with default app”, “Show in Finder / Explorer” | “Download” |
| `Esc` goes from zoom to fit first, then leaves full screen | the browser leaves full screen first |

Some shortcuts belong to the browser and never reach the page, for example `Ctrl/⌘ + W`, `T` and `N`. `Ctrl/⌘ + Shift + P`
opens a private window in Firefox; the command palette also opens with `Ctrl/⌘ + K`.

## Update and backup

- **Update**: pull the new image and create the container again. Settings and cache stay in `/config`; pages that are open
  go on working.
- **Backup**: `/config` without `cache/`. The cache is made again when it is missing.

## Without Docker

```bash
pnpm install && pnpm build
pnpm server:build
PC_CONFIG_DIR="$HOME/.config/photo-commander-server" \
PC_WEB_DIR="$(echo "$PWD"/dist/*/browser)" \
PC_PHOTOS_ROOTS="$HOME/Pictures" \
  src-tauri/target/release/photo-commander-server      # http://127.0.0.1:8080
```

Without `PC_BIND` the server listens only on `127.0.0.1`. `--help` names all variables, `--healthcheck` asks the running
server.

## If something does not work

| What you see | Reason |
|---|---|
| `403` and a host name | the name is missing in `PC_ALLOWED_HOSTS` |
| the grid is empty, the log warns that a folder is not there | `/photos` is not mapped or the drive is not mounted |
| “folder cannot be read” | `PUID:PGID` may not read the folder |
| the container stops, the log says “overlap” | `/config` lies inside a photo folder or the other way round |
| the container stops, the log says “cannot be written” | started with `--user`, but `/config` belongs to somebody else |
