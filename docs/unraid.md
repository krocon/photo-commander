# Photo Commander on Unraid

**English** · [Deutsch](unraid-de.md)

Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or
sponsored by Lime Technology, Inc.

Photo Commander as a Docker container on Unraid: the photos stay on a share, you look at them in the browser. Settings,
security and reverse proxy in detail: [`server.md`](server.md).

> Tried on Unraid 7.4.1 with version 1.1.0.

## Installing

You need Unraid with the Docker service switched on and a share with photos, e.g. `/mnt/user/Photos`.

1. **Apps** tab → search for `photo-commander` → **Install**.
2. Fill in **Photos**: the share with your photos. Everything else can stay as it is.
3. **Apply**. Unraid pulls the image and starts the container.
4. In the Docker tab click the icon → **WebUI**.

### Without the Apps tab

If the Apps tab does not show Photo Commander (yet), put its template on the flash drive yourself:

1. In the Unraid terminal:

   ```bash
   wget -O /boot/config/plugins/dockerMan/templates-user/my-photo-commander.xml \
     https://raw.githubusercontent.com/krocon/unraid-templates/main/templates/photo-commander.xml
   ```

2. Docker tab → **Add Container** → in the field **Template** choose `photo-commander` under “User templates”.
3. Go on with step 2 above.

It also works without the template: “Add Container”, repository `ghcr.io/krocon/photo-commander:latest`, and the fields of the
table added by hand.

## Fields

| Field | In the container | Default | Meaning |
|---|---|---|---|
| WebUI (port) | `8080` | `8100` | port of the interface; if it is taken, change only the host port |
| Photos (path) | `/photos` | – | the share with the photos, access mode **Read Only** |
| Appdata (path) | `/config` | `/mnt/user/appdata/photo-commander` | settings and the cache (up to about 4 GB) |
| Password | `PC_PASSWORD` | empty | if set, the browser asks for it (any user name) |
| Writable sidecars (optional) | `PC_WRITABLE` | `false` | set to `true` (and switch **Photos** to **Read/Write**) to save JSON sidecars, variants and exports; original photo files remain strictly immutable |
| Client proofing (optional) | `PC_PROOFING` | `false` | set to `true` together with `PC_PROOFING_PASSWORD` to expose the isolated `/proofing` client gallery (optional: `PC_PROOFING_WATERMARK`, `PC_PROOFING_ROOTS`) |
| Allowed host names (advanced) | `PC_ALLOWED_HOSTS` | empty | only for a reverse proxy or a name with a dot, e.g. `photos.example.com,tower.fritz.box` |
| PUID, PGID (advanced) | | `99`, `100` | user `nobody`, group `users`; must be able to read the photos |
| UMASK (advanced) | | `022` | permissions of new files in appdata |

Without a password everybody in your network can see and download the photos of the share. Map only what you want to show.

**Several shares**: “Add another Path”, container path below `/photos`, e.g. `/photos/scans`, host path e.g.
`/mnt/user/Scans`, access mode “Read Only”. It appears as a folder in the tree.

**Appdata** should lie on the SSD (cache pool): the thumbnails are there. The limits of the cache are in the settings of Photo
Commander.

## Opening it

- At home: `http://<IP>:8100`, `http://tower:8100` or `http://tower.local:8100`. A name with another ending, such as
  `tower.fritz.box`, belongs into **Allowed host names**; otherwise the answer is `403`.
- From outside only through a reverse proxy with HTTPS and with a password: [`server.md`](server.md#access-and-security).

## Good to know

- **Sleeping disks**: opening a folder reads it from the disk, so the disk wakes up. The number of photos beside a folder in
  the tree appears only for folders that have been read; nothing is read just to count.
- “Include subfolders” on a very large share reads every folder once. The list is kept; the next time it appears at once and is
  compared with the disk in the background.
- **Update**: Docker tab → “Check for Updates”. Settings and cache stay in appdata.
- **Backup**: `appdata/photo-commander` without `cache/`.
- **Editing & variants on Unraid (`PC_WRITABLE=true`)**: To rate photos, edit sidecars or export into a subfolder from
  the web UI, add `PC_WRITABLE=true` and change the **Photos** mount from *Read Only* to *Read/Write*. Photo Commander
  still never modifies, renames or deletes original photo files (`A46`).
- **Client proofing (`/proofing`)**: To let clients select favorites without giving them access to your main library or
  originals, add `PC_PROOFING=true`, a separate `PC_PROOFING_PASSWORD`, optionally `PC_PROOFING_WATERMARK` and
  `PC_PROOFING_ROOTS` (e.g. `/photos/Wedding-2026`). Client picks and comments are stored only in
  `appdata/photo-commander/proofing/`, so your **Photos** share can stay **Read Only**. Expose `/proofing` outside your
  LAN only via a reverse proxy with HTTPS ([`server.md`](server.md#client-proofing-pc_proofing)).
- **The container does not start**: the reason is in the log (click the icon → “Logs”), see
  [`server.md`](server.md#if-something-does-not-work).
