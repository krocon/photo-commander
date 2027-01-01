# Photo Commander MCP Server

**English** · [Deutsch](mcp-de.md)

`photo-commander-mcp` exposes your Photo Commander photo library to AI agents via the **Model Context Protocol (MCP,
protocol version `2025-03-26`)**. Agents such as Claude Desktop, Antigravity or Cursor can browse folders, inspect
previews visually, read EXIF metadata and edit chains — and, when explicitly enabled, tag photos, manage non-destructive
development variants and ordered action chains, apply presets, and export developed photos.

The binary is built as a standalone Rust workspace crate (`src-tauri/mcp/`) directly on `pc_lib` with
`default-features = false` — zero Tauri, GTK or WebKit dependencies. It runs through the exact same `AppCore`,
`LinkGuard`, `PhotoRegistry`, `sidecar_store`, `export_writer`, `presets` and memory `Budget` as the desktop app and
HTTP server ([`architecture.md`](architecture.md), `A59–A60`).

## Building from source

You need Rust 1.95 or later (no Node/WebKit build required for the standalone MCP binary).

```bash
pnpm mcp:build
# or directly with Cargo:
cargo build --manifest-path src-tauri/Cargo.toml -p photo-commander-mcp --release
```

This builds `src-tauri/target/release/photo-commander-mcp` (`.exe` on Windows).

Verify the binary:

```bash
src-tauri/target/release/photo-commander-mcp --version
src-tauri/target/release/photo-commander-mcp --help
```

## CLI flags and environment variables

`photo-commander-mcp` is **fail-closed**: missing photo roots, relative paths, `..` path segments, invalid boolean
values or any overlap between photo roots and app folders abort startup immediately with a non-zero exit code and a
message on `stderr`. CLI flags override the corresponding environment variables.

| CLI flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `--roots <path1>[:<path2>]` | `PC_PHOTOS_ROOTS` | *(required)* | One or more absolute photo root directories, separated by `:` (Windows: `;`) or repeated `--roots`. Must not be empty, relative, or contain `..` |
| `--config-dir <path>` | `PC_CONFIG_DIR` | OS app config dir | Settings and presets (`presets/*.json`). Must not overlap `--roots` (`A38`) |
| `--cache-dir <path>` | `PC_CACHE_DIR` | OS app cache dir (or `<config-dir>/cache` if `--config-dir` is set) | Scan lists, thumbnails and previews. Must not overlap `--roots` (`A38`) |
| `--writable` | `PC_WRITABLE` | `false` (**read-only**) | Enable write tools (`true`/`false`/`1`/`0` in env). Without `--writable` or `PC_WRITABLE=true`, all 6 write tools are hidden and refused |
| `--transport stdio` | – | `stdio` | Newline-delimited JSON-RPC 2.0 on `stdin`/`stdout`; logs go strictly to `stderr` |
| `--http <ip:port>` | – | – | Serve Streamable HTTP (`POST /mcp`, `application/json`) on the given address; enforces `Host` (`localhost`/IP) and same-host `Origin` checks |
| `-h`, `--help` | – | – | Print usage and exit |
| `-V`, `--version` | – | – | Print version and exit |

Default OS app directories (shared with the desktop app when not overridden):

| System | `--config-dir` default | `--cache-dir` default |
|---|---|---|
| macOS | `~/Library/Application Support/io.github.krocon.photocommander` | `~/Library/Caches/io.github.krocon.photocommander` |
| Linux | `~/.config/io.github.krocon.photocommander` | `~/.cache/io.github.krocon.photocommander` |
| Windows | `%APPDATA%\io.github.krocon.photocommander` | `%LOCALAPPDATA%\io.github.krocon.photocommander\cache` |

## Optional integration in `photo-commander-server`

The HTTP/Docker server (`photo-commander-server`) embeds the exact same MCP handler and can expose it under
`POST /mcp` alongside the web UI:

| Variable | Default | Meaning |
|---|---|---|
| `PC_MCP_ENABLED` | `false` | Enable `POST /mcp` (`true`/`false`/`1`/`0`). When `false`, `POST /mcp` returns `404` |

When enabled, `/mcp` shares the server's `AppCore` and cache and sits behind every existing security guard
([`server.md`](server.md#access-and-security)):

- **`PC_PASSWORD`**: protects `POST /mcp` via HTTP Basic Auth (use HTTPS via a reverse proxy outside your LAN).
- **`PC_ALLOWED_HOSTS`**: protects against DNS rebinding.
- **`Origin` / `Sec-Fetch-Site`**: rejects cross-origin browser requests.
- **`PC_WRITABLE`**: defaults to `false`, keeping MCP strictly read-only unless you explicitly set `PC_WRITABLE=true`
  and mount `/photos` writable instead of `:ro`.

## Security model

`photo-commander-mcp` enforces the same invariants as the desktop app and HTTP server:

- **Original-protection invariant (`A46`)**: original photo files are strictly immutable — never modified, renamed,
  truncated or deleted. Every read opens originals read-only via `PhotoFile::open` and `LinkGuard` (folder symlinks are
  never followed; file symlinks are allowed only when their resolved target lies inside `--roots`). Static audit tests
  in `write_guard.rs` inspect `src-tauri/mcp/src/` and guarantee zero raw writing `std::fs` calls in the MCP crate.
- **Read-only by default (`A47`, `A60`)**: without `--writable` / `PC_WRITABLE=true`, all 6 writing tools are **omitted
  from `tools/list`** and **hard-refused server-side** with `isError: true` and error code `read_only` if called
  directly. Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint: false`, `idempotentHint`).
- **Safe variant deletion**: `delete_variant` removes only numbered variant sidecar files (`<photo>.<nn>.json`, e.g.
  `.01.json`) and strictly refuses to delete base originals.
- **Safe exports**: `export_photos` writes only into a subfolder inside the allowed photo roots (default `jpg-out`),
  strictly refuses overwriting any existing original photo file (`would_overwrite_original`), rejects symlinks and path
  traversal, caps batches at **500 photos per call**, and obeys the shared decode/file memory budget (`A17`).
- **No overlap (`A38`)**: `--config-dir` and `--cache-dir` may never lie inside `--roots` or vice versa (including
  through symlinks).
- **No filenames in logs**: logs and errors go strictly to `stderr` (never `stdout`) and never include photo file names,
  folder names or stack traces.

## MCP Tools (14)

All tools expose strict JSON Schemas (`inputSchema`) and return deterministic JSON payloads in both `content` and
`structuredContent` (plus `ImageContent` for previews).

### Read-only tools (8 — always available)

| Tool | Parameters | Description & return value |
|---|---|---|
| `list_roots` | *(none)* | Lists allowed photo roots and current write mode: `{ writable, roots: [{ path, name }] }` |
| `list_folders` | `path?: string` | Lists immediate subfolders within allowed roots along with known cached photo counts |
| `list_photos` | `folder: string`, `recursive?: boolean`, `minRating?: 0..5`, `maxRating?: 0..5`, `colors?: ('red'\|'yellow'\|'green'\|'blue')[]`, `rejected?: 'all'\|'hide'\|'only'`, `format?: 'all'\|'jpeg'\|'raw'\|'other'`, `hasEdits?: boolean`, `variants?: 'all'\|'originalsOnly'\|'variantsOnly'`, `query?: string`, `limit?: 1..500` (default `100`), `offset?: number` | Scans the folder via `AppCore` (using the scan cache) and returns `{ scanId, total, returned, offset, photos: [{ id, sourceId, variant, variantLabel, name, rel, format, size, modifiedMs, tags, opCount, editHash }] }` |
| `get_photo_info` | `scanId: string`, `photoId: string` | Returns EXIF metadata, pixel dimensions, embedded preview size, current `tags`, all sibling variants of the same original, and the count & list of `ops` |
| `get_photo_preview` | `scanId: string`, `photoId: string`, `size?: 256\|512\|1024` (default `512`), `unedited?: boolean` (default `false`) | Renders via `AppCore` (disk cache + memory budget) and returns the JPEG as MCP `ImageContent` (`type: "image"`, `mimeType: "image/jpeg"`, Base64) plus a compact metadata text block — ideal for vision-capable models |
| `get_edit_ops` | `scanId: string`, `photoId: string` | Returns the full `PhotoSidecar` (`ops`, `tags`, `editHash`, `label`) |
| `detect_portrait_masks` | `scanId: string`, `photoId: string`, `target: 'teeth' \| 'eyes' \| 'iris' \| 'glasses' \| 'catchlight' \| 'blemishes' \| 'skin' \| 'skinTone' \| 'underEyes' \| 'wrinkles' \| 'lips' \| 'dodgeBurn' \| 'faceContour' \| 'quickPortrait' \| 'beautySuite' \| 'subject' \| 'background' \| 'portraitBokeh'`, `seeds?: { x: number, y: number }[]` (max `16`), `faceIndices?: number[]`, `intensity?: 0..100` (default `60`), `style?: 'natural' \| 'studio' \| 'editorial'` | Locally detects portrait regions, subject/background mattes & retouch recipes (`A68`, `A69`, `A71–A77`, `A86`) and returns `{ method: 'autoFace' \| 'seed', regions, suggestedOp, suggestedOps }`. Without `seeds`, runs offline face/landmark or subject segmentation (`tract-onnx`) across all or selected (`faceIndices`) faces with sclera and Fitzpatrick I–VI skin calibration; with `seeds`, runs pure-Rust seed fallbacks. Always read-only — never writes to disk |
| `analyze_portrait_quality` | `scanId: string`, `photoIds: string[]` (`1..200`) | Runs strictly read-only local eye openness (EAR blink state: `open \| squinting \| closed`) and Laplacian eye sharpness (`0..100`) analysis on up to 200 photos using the FaceMesh (`A79`) with in-memory LRU caching. Never writes to disk |

### Writable tools (6 — require `--writable` / `PC_WRITABLE=true`)

Hidden in `tools/list` and refused with `read_only` in read-only mode.

| Tool | Parameters | Description & return value |
|---|---|---|
| `set_photo_tags` | `scanId: string`, `photoIds: string[]`, `rating?: 0..5`, `color?: 'red'\|'yellow'\|'green'\|'blue'\|null`, `rejected?: boolean` | Updates tags in `.photo-commander.json` (and mirrors to existing sidecars) and returns updated `ItemState[]` |
| `update_edit_ops` | `scanId: string`, `photoId: string`, `action` (see below) | Mutates the ordered edit action chain (`append`, `update`, `delete`, `reorder`, `replaceAll`, `reset`), validates, saves atomically, and returns the updated `PhotoSidecar` including its new `editHash` |
| `create_variant` | `scanId: string`, `sourcePhotoId: string`, `fromPhotoId?: string`, `label?: string`, `ops?: EditOpTemplate[]` | Creates a new numbered development variant sidecar (`.01.json`, `.02.json`, …) and returns `{ entry, state }` |
| `delete_variant` | `scanId: string`, `photoId: string` | Deletes a numbered variant sidecar (`.nn.json`). Refuses originals |
| `batch_apply_ops` | `scanId: string`, `photoIds: string[]`, `ops?: EditOpTemplate[]`, `preset?: string`, `portraitProfile?: { target?: 'quickPortrait'\|'beautySuite', style?: 'natural'\|'studio'\|'editorial', intensity?: 0..100 }`, `headshotFraming?: { preset?: 'square1x1'\|'portrait4x5'\|'classic2x3'\|'passport', eyeLine?: 0.25..0.5, faceScale?: 0.18..0.55, straighten?: boolean, dryRun?: boolean }`, `seriesMatch?: { referencePhotoId: string, matchExposure?: boolean, matchWhiteBalance?: boolean, strength?: 0..100 }`, `mode?: 'append'\|'replaceTypes'\|'replaceAll'` (default `'replaceTypes'`) | Applies edit operations, a saved preset slug, a coordinate-free Smart Portrait Profile (`A78`), deterministic Auto-Headshot Framing (`A83`), or Series Look Matching (`A84`) atomically to multiple photos/variants |
| `export_photos` | `scanId: string`, `photoIds: string[]` (max `500`), `profile?: string` (built-in `web-social`\|`print-original`\|`client-preview` or saved slug), `format?: 'jpeg'\|'png'\|'webp'\|'tiff'` (default `'jpeg'`), `quality?: 60..100` (default `90`), `bitDepth?: 8\|16`, `maxSide?: 64..16384\|null`, `colorSpace?: 'srgb'\|'displayP3'\|'original'` (default `'srgb'`), `keepExif?: boolean` (default `true`), `outputSharpen?: 0..100`, `watermark?: { text: string, position?: 'bottomRight'\|'bottomLeft'\|'center'\|'tiled', opacity?: 5..100, scale?: 0.5..2.0 }`, `subfolder?: string` (default `"jpg-out"`), `conflict?: 'unique'\|'skip'\|'overwrite'` (default `'unique'`), `excludeRejected?: boolean` (default `true`) | Runs synchronously until the batch completes (applying optional export profile, output sharpening and pure-Rust watermark, `A87`) and returns `{ written, skipped, failed, outputs, durationMs }`. Refuses overwriting originals (`would_overwrite_original`) |

#### `update_edit_ops` actions

- `{ "kind": "append", "op": "<opType>", "params": { ... }, "label": "..." }` — append a new step to the end of the chain.
- `{ "kind": "update", "id": "<opId>", "params": { ... }, "enabled": true, "label": "..." }` — modify parameters, toggle `enabled`, or relabel an existing step.
- `{ "kind": "delete", "id": "<opId>" }` — delete any step in the chain (including mid-chain); remaining steps stay valid.
- `{ "kind": "reorder", "orderedIds": ["op_02", "op_01", ...] }` — reorder existing steps.
- `{ "kind": "replaceAll", "ops": [ ... ] }` — replace the entire chain with a validated list of `EditOp` entries.
- `{ "kind": "reset" }` — remove all known edit operations (preserves unknown forward-compatibility ops if any).

## MCP Resources (3)

Discoverable via `resources/list` and readable via `resources/read`:

| URI | MIME type | Content |
|---|---|---|
| `photocommander://schemas/sidecar-v1` | `application/schema+json` | Embedded JSON Schema (Draft 2020-12) for `<photo>.json` and `<photo>.<nn>.json` ([`schemas/sidecar-v1.schema.json`](schemas/sidecar-v1.schema.json)) |
| `photocommander://schemas/folder-index-v1` | `application/schema+json` | Embedded JSON Schema for `.photo-commander.json` ([`schemas/folder-index-v1.schema.json`](schemas/folder-index-v1.schema.json)) |
| `photocommander://presets` | `application/json` | Live JSON list of saved presets from `<config>/presets/` ([`schemas/preset-v1.schema.json`](schemas/preset-v1.schema.json)) |

## Client configuration

Replace `/absolute/path/to/photo-commander-mcp` and `/Users/you/Pictures` with your actual absolute paths. Start
read-only first and add `--writable` only once you want the agent to write tags, sidecars, variants or exports.

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or
`%APPDATA%\Claude\claude_desktop_config.json` (Windows).

Read-only (recommended default):

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absolute/path/to/photo-commander-mcp",
      "args": ["--roots", "/Users/you/Pictures"]
    }
  }
}
```

Writable (tagging, variants, edits and exports enabled; originals remain immutable):

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absolute/path/to/photo-commander-mcp",
      "args": [
        "--roots",
        "/Users/you/Pictures:/Volumes/NAS/Photos",
        "--writable"
      ]
    }
  }
}
```

### Antigravity

Add to your Antigravity MCP configuration (`~/.gemini/antigravity/mcp_config.json` or MCP server settings).

Read-only:

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absolute/path/to/photo-commander-mcp",
      "args": ["--roots", "/Users/you/Pictures"]
    }
  }
}
```

Writable:

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absolute/path/to/photo-commander-mcp",
      "args": ["--roots", "/Users/you/Pictures", "--writable"]
    }
  }
}
```

### Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global).

Read-only:

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absolute/path/to/photo-commander-mcp",
      "args": ["--roots", "/Users/you/Pictures"]
    }
  }
}
```

Writable (with environment variables instead of flags):

```json
{
  "mcpServers": {
    "photo-commander": {
      "command": "/absolute/path/to/photo-commander-mcp",
      "env": {
        "PC_PHOTOS_ROOTS": "/Users/you/Pictures",
        "PC_WRITABLE": "true"
      }
    }
  }
}
```

### Docker / Server (`POST /mcp`) and standalone `--http`

#### Option A: Inside `photo-commander-server` (Docker)

Read-only container with MCP enabled:

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -e PC_MCP_ENABLED=true \
  -e PC_PASSWORD="replace-with-a-long-random-password" \
  -v /path/to/photos:/photos:ro \
  -v /path/to/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Writable container (sidecars, variants and exports enabled; originals remain immutable):

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -e PC_MCP_ENABLED=true \
  -e PC_WRITABLE=true \
  -e PC_PASSWORD="replace-with-a-long-random-password" \
  -v /path/to/photos:/photos \
  -v /path/to/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Connect any Streamable HTTP MCP client (for example Antigravity or Cursor):

```json
{
  "mcpServers": {
    "photo-commander-nas": {
      "url": "http://127.0.0.1:8080/mcp",
      "headers": {
        "Authorization": "Basic <base64-of-user:your-password>"
      }
    }
  }
}
```

Outside your local network, put a reverse proxy with HTTPS in front of the container and add its domain to
`PC_ALLOWED_HOSTS` ([`server.md`](server.md#access-and-security)).

#### Option B: Standalone Streamable HTTP binary

```bash
src-tauri/target/release/photo-commander-mcp \
  --roots "$HOME/Pictures" \
  --http 127.0.0.1:8081
# Add --writable when write tools should be enabled.
```

Then point your HTTP MCP client to `http://127.0.0.1:8081/mcp`.

## Practical workflow examples

Once connected (with `--writable` for prompts that tag, edit or export), you can drive Photo Commander naturally:

### 1. Cull blurry or unusable shots visually

> "Scan `/Users/you/Pictures/2025-Iceland` with `list_photos`. Inspect each photo using `get_photo_preview` at 512 px
> (and 1024 px if unsure). Mark clearly out-of-focus shots, accidental floor frames, or closed eyes as rejected using
> `set_photo_tags`, and give the strongest 10 landscapes 4 or 5 stars. Summarise your picks before finishing."

### 2. Create a non-destructive B&W 16:9 variant

> "Take the 5-star portraits in `/Users/you/Pictures/2025-Portrait`. For each one, create a new variant via
> `create_variant` labelled `B&W 16:9` with a subtle `+18` contrast boost, a warm `monochrome` channel mix (`0.35`,
> `0.55`, `0.10`), and a `16:9` crop. Do not touch the base sidecar or original files."

### 3. Mid-chain edit adjustment

> "Inspect the edit chain of `DSC01510.ARW` (`variant: "01"`) using `get_edit_ops`. Remove the `contrast` step in the
> middle of the chain with `update_edit_ops` (`kind: "delete"`), increase `exposure` by `+0.3 EV` (`kind: "update"`),
> and show me the updated result with `get_photo_preview`."

### 4. Batch export 4+ star photos

> "List all photos in `/Users/you/Pictures/2025-Iceland` with `minRating: 4` and `rejected: "hide"`. Export them using
> `export_photos` as sRGB JPEGs (quality `90`, `maxSide: 2048`, `keepExif: true`, `excludeRejected: true`) into the
> `jpg-out` subfolder."

### 5. Non-destructive portrait teeth retouching

> "Create a new variant labelled `Portrait Retouch` for `WED_0412.ARW` via `create_variant`. Call
> `detect_portrait_masks` with `target: "teeth"` (no seeds needed for automatic detection across all smiling faces).
> Append the returned `suggestedOp` using `update_edit_ops`, inspect the result at `1024 px` via `get_photo_preview`,
> and tune `yellowReduce` / `lift` / `warmthPreserve` if needed so the lighting stays natural."
