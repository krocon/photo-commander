# Photo Commander auf Unraid

[English](unraid.md) · **Deutsch**

Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or
sponsored by Lime Technology, Inc.

Photo Commander als Docker-Container auf Unraid: Die Fotos bleiben auf einem Share, angesehen werden sie im Browser.
Einstellungen, Sicherheit und Reverse Proxy im Einzelnen: [`server-de.md`](server-de.md).

> Das Image `ghcr.io/krocon/photo-commander` gibt es erst **nach dem ersten Release**; vorher scheitert die Installation, wenn
> Unraid es laden will. Auf einem **echten Unraid-Server** wurde Photo Commander **noch nicht ausprobiert**.

## Installieren

Du brauchst Unraid mit eingeschaltetem Docker-Dienst und einen Share mit Fotos, z. B. `/mnt/user/Photos`. In den Community Apps
ist Photo Commander noch nicht, darum legst du die Vorlage selbst auf den Stick:

1. Im Unraid-Terminal:

   ```bash
   wget -O /boot/config/plugins/dockerMan/templates-user/my-photo-commander.xml \
     https://raw.githubusercontent.com/krocon/photo-commander/main/docker/unraid-template.xml
   ```

2. Docker-Tab → **Add Container** → im Feld **Template** unter den eigenen Vorlagen `photo-commander` wählen.
3. **Photos** ausfüllen: der Share mit deinen Fotos. Alles andere kann bleiben, wie es ist.
4. **Apply**. Unraid lädt das Image und startet den Container.
5. Im Docker-Tab auf das Icon klicken → **WebUI**.

Ohne Vorlage geht es auch: „Add Container“, Repository `ghcr.io/krocon/photo-commander:latest`, und die Felder der Tabelle von
Hand anlegen.

## Felder

| Feld | Im Container | Vorgabe | Bedeutung |
|---|---|---|---|
| WebUI (Port) | `8080` | `8080` | Port der Oberfläche; ist er belegt, nur den Host-Port ändern |
| Photos (Pfad) | `/photos` | – | der Share mit den Fotos, Access Mode **Read Only** |
| Appdata (Pfad) | `/config` | `/mnt/user/appdata/photo-commander` | Einstellungen und Cache (bis etwa 4 GB) |
| Password | `PC_PASSWORD` | leer | wenn gesetzt, fragt der Browser danach (Benutzername beliebig) |
| Allowed host names (advanced) | `PC_ALLOWED_HOSTS` | leer | nur für einen Reverse Proxy oder einen Namen mit Punkt, z. B. `photos.example.com,tower.fritz.box` |
| PUID, PGID (advanced) | | `99`, `100` | Benutzer `nobody`, Gruppe `users`; muss die Fotos lesen dürfen |
| UMASK (advanced) | | `022` | Rechte neuer Dateien in appdata |

Ohne Passwort kann jeder in deinem Netz die Fotos des Shares sehen und herunterladen. Häng nur ein, was du zeigen willst.

**Mehrere Shares**: „Add another Path“, Container Path unter `/photos`, z. B. `/photos/scans`, Host Path z. B.
`/mnt/user/Scans`, Access Mode „Read Only“. Er erscheint als Ordner im Baum.

**Appdata** sollte auf der SSD (Cache-Pool) liegen: Dort sind die Thumbnails. Die Grenzen des Caches stehen in den Einstellungen
von Photo Commander.

## Öffnen

- Zu Hause: `http://<IP>:8080`, `http://tower:8080` oder `http://tower.local:8080`. Ein Name mit anderer Endung wie
  `tower.fritz.box` gehört in **Allowed host names**, sonst kommt `403`.
- Von außen nur über einen Reverse Proxy mit HTTPS und mit Passwort:
  [`server-de.md`](server-de.md#zugang-und-sicherheit).

## Gut zu wissen

- **Schlafende Platten**: Einen Ordner zu öffnen liest ihn von der Platte, sie wacht also auf. Die Zahl der Fotos neben einem
  Ordner im Baum erscheint nur bei schon gelesenen Ordnern; nur zum Zählen wird nichts gelesen.
- „Unterordner einschließen“ auf einem sehr großen Share liest jeden Ordner einmal. Die Liste bleibt gespeichert; beim nächsten
  Mal erscheint sie sofort und wird im Hintergrund mit der Platte verglichen.
- **Update**: Docker-Tab → „Check for Updates“. Einstellungen und Cache bleiben in appdata.
- **Sicherung**: `appdata/photo-commander` ohne `cache/`.
- **Der Container startet nicht**: Der Grund steht im Log (Icon anklicken → „Logs“), siehe
  [`server-de.md`](server-de.md#wenn-etwas-nicht-geht).
