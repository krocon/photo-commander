# Photo Commander auf Unraid

[English](unraid.md) · **Deutsch**

Unraid® is a registered trademark of Lime Technology, Inc. This application is not affiliated with, endorsed, or
sponsored by Lime Technology, Inc.

Photo Commander als Docker-Container auf Unraid: Die Fotos bleiben auf einem Share, angesehen werden sie im Browser.
Einstellungen, Sicherheit und Reverse Proxy im Einzelnen: [`server-de.md`](server-de.md).

> Ausprobiert auf Unraid 7.4.1 mit Version 1.1.0.

## Installieren

Du brauchst Unraid mit eingeschaltetem Docker-Dienst und einen Share mit Fotos, z. B. `/mnt/user/Photos`.

1. Tab **Apps** → nach `photo-commander` suchen → **Install**.
2. **Photos** ausfüllen: der Share mit deinen Fotos. Alles andere kann bleiben, wie es ist.
3. **Apply**. Unraid lädt das Image und startet den Container.
4. Im Docker-Tab auf das Icon klicken → **WebUI**.

### Ohne den Tab Apps

Zeigt der Tab Apps Photo Commander (noch) nicht, legst du die Vorlage selbst auf den Stick:

1. Im Unraid-Terminal:

   ```bash
   wget -O /boot/config/plugins/dockerMan/templates-user/my-photo-commander.xml \
     https://raw.githubusercontent.com/krocon/unraid-templates/main/templates/photo-commander.xml
   ```

2. Docker-Tab → **Add Container** → im Feld **Template** unter „User templates“ `photo-commander` wählen.
3. Weiter mit Schritt 2 von oben.

Ohne Vorlage geht es auch: „Add Container“, Repository `ghcr.io/krocon/photo-commander:latest`, und die Felder der Tabelle von
Hand anlegen.

## Felder

| Feld | Im Container | Vorgabe | Bedeutung |
|---|---|---|---|
| WebUI (Port) | `8080` | `8100` | Port der Oberfläche; ist er belegt, nur den Host-Port ändern |
| Photos (Pfad) | `/photos` | – | der Share mit den Fotos, Access Mode **Read Only** |
| Appdata (Pfad) | `/config` | `/mnt/user/appdata/photo-commander` | Einstellungen und Cache (bis etwa 4 GB) |
| Password | `PC_PASSWORD` | leer | wenn gesetzt, fragt der Browser danach (Benutzername beliebig) |
| Schreibmodus Sidecars (optional) | `PC_WRITABLE` | `false` | auf `true` setzen (und **Photos** auf **Read/Write** umstellen), um JSON-Seitendateien, Varianten und Exporte zu speichern; Originale bleiben strikt unveränderlich |
| Kunden-Proofing (optional) | `PC_PROOFING` | `false` | auf `true` zusammen mit `PC_PROOFING_PASSWORD` setzen, um die isolierte Auswahl-Galerie `/proofing` freizuschalten (optional: `PC_PROOFING_WATERMARK`, `PC_PROOFING_ROOTS`) |
| Allowed host names (advanced) | `PC_ALLOWED_HOSTS` | leer | nur für einen Reverse Proxy oder einen Namen mit Punkt, z. B. `photos.example.com,tower.fritz.box` |
| PUID, PGID (advanced) | | `99`, `100` | Benutzer `nobody`, Gruppe `users`; muss die Fotos lesen dürfen |
| UMASK (advanced) | | `022` | Rechte neuer Dateien in appdata |

Ohne Passwort kann jeder in deinem Netz die Fotos des Shares sehen und herunterladen. Häng nur ein, was du zeigen willst.

**Mehrere Shares**: „Add another Path“, Container Path unter `/photos`, z. B. `/photos/scans`, Host Path z. B.
`/mnt/user/Scans`, Access Mode „Read Only“. Er erscheint als Ordner im Baum.

**Appdata** sollte auf der SSD (Cache-Pool) liegen: Dort sind die Thumbnails. Die Grenzen des Caches stehen in den Einstellungen
von Photo Commander.

## Öffnen

- Zu Hause: `http://<IP>:8100`, `http://tower:8100` oder `http://tower.local:8100`. Ein Name mit anderer Endung wie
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
- **Bearbeiten & Varianten auf Unraid (`PC_WRITABLE=true`)**: Wenn du im Browser bewerten, Sidecars bearbeiten oder in
  einen Unterordner exportieren möchtest, ergänze `PC_WRITABLE=true` und stelle den **Photos**-Pfad von *Read Only* auf
  *Read/Write* um. Original-Fotodateien werden dennoch niemals geändert, umbenannt oder gelöscht (`A46`).
- **Kunden-Proofing (`/proofing`)**: Damit Kunden bequem Favoriten markieren können, ohne deine Hauptbibliothek oder
  Originale zu sehen, ergänze `PC_PROOFING=true`, ein eigenes `PC_PROOFING_PASSWORD` sowie optional
  `PC_PROOFING_WATERMARK` und `PC_PROOFING_ROOTS` (z. B. `/photos/Hochzeit-2026`). Alle Kunden-Auswahlen und Kommentare
  landen ausschließlich in `appdata/photo-commander/proofing/`, dein **Photos**-Share kann also **Read Only** bleiben.
  Nach außen immer nur über einen Reverse Proxy mit HTTPS freigeben ([`server-de.md`](server-de.md#kunden-proofing-pc_proofing)).
- **Der Container startet nicht**: Der Grund steht im Log (Icon anklicken → „Logs“), siehe
  [`server-de.md`](server-de.md#wenn-etwas-nicht-geht).
