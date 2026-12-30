# Photo Commander on Unraid

**English** · [Deutsch](unraid-de.md)

Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or
sponsored by Lime Technology, Inc.

Photo Commander as a Docker container on Unraid: the photos stay on a share, you look at them in the browser. Settings,
security and reverse proxy in detail: [`server.md`](server.md).

> The image `ghcr.io/krocon/photo-commander` exists only **after the first release**; before that the installation fails when
> Unraid pulls it. Photo Commander has **not been tried on a real Unraid server** yet.

## Installing

You need Unraid with the Docker service switched on and a share with photos, e.g. `/mnt/user/Photos`. Photo Commander is not in
the Community Apps yet, so you put its template on the flash drive yourself:

1. In the Unraid terminal:

   ```bash
   wget -O /boot/config/plugins/dockerMan/templates-user/my-photo-commander.xml \
     https://raw.githubusercontent.com/krocon/photo-commander/main/docker/unraid-template.xml
   ```

2. Docker tab → **Add Container** → in the field **Template** choose `photo-commander` among your own templates.
3. Fill in **Photos**: the share with your photos. Everything else can stay as it is.
4. **Apply**. Unraid pulls the image and starts the container.
5. In the Docker tab click the icon → **WebUI**.

It also works without the template: “Add Container”, repository `ghcr.io/krocon/photo-commander:latest`, and the fields of the
table added by hand.

## Fields

| Field | In the container | Default | Meaning |
|---|---|---|---|
| WebUI (port) | `8080` | `8080` | port of the interface; if it is taken, change only the host port |
| Photos (path) | `/photos` | – | the share with the photos, access mode **Read Only** |
| Appdata (path) | `/config` | `/mnt/user/appdata/photo-commander` | settings and the cache (up to about 4 GB) |
| Password | `PC_PASSWORD` | empty | if set, the browser asks for it (any user name) |
| Allowed host names (advanced) | `PC_ALLOWED_HOSTS` | empty | only for a reverse proxy or a name with a dot, e.g. `photos.example.com,tower.fritz.box` |
| PUID, PGID (advanced) | | `99`, `100` | user `nobody`, group `users`; must be able to read the photos |
| UMASK (advanced) | | `022` | permissions of new files in appdata |

Without a password everybody in your network can see and download the photos of the share. Map only what you want to show.

**Several shares**: “Add another Path”, container path below `/photos`, e.g. `/photos/scans`, host path e.g.
`/mnt/user/Scans`, access mode “Read Only”. It appears as a folder in the tree.

**Appdata** should lie on the SSD (cache pool): the thumbnails are there. The limits of the cache are in the settings of Photo
Commander.

## Opening it

- At home: `http://<IP>:8080`, `http://tower:8080` or `http://tower.local:8080`. A name with another ending, such as
  `tower.fritz.box`, belongs into **Allowed host names**; otherwise the answer is `403`.
- From outside only through a reverse proxy with HTTPS and with a password: [`server.md`](server.md#access-and-security).

## Good to know

- **Sleeping disks**: opening a folder reads it from the disk, so the disk wakes up. The number of photos beside a folder in
  the tree appears only for folders that have been read; nothing is read just to count.
- “Include subfolders” on a very large share reads every folder once. The list is kept; the next time it appears at once and is
  compared with the disk in the background.
- **Update**: Docker tab → “Check for Updates”. Settings and cache stay in appdata.
- **Backup**: `appdata/photo-commander` without `cache/`.
- **The container does not start**: the reason is in the log (click the icon → “Logs”), see
  [`server.md`](server.md#if-something-does-not-work).
