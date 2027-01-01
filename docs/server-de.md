# Photo Commander als Server

[English](server.md) · **Deutsch**

Für ein NAS oder einen Heimserver: Photo Commander läuft in einem Container, du öffnest ihn im Browser, am PC oder am Tablet.
Ein Container, ein Prozess, dieselbe Oberfläche wie in der Desktop-App. Unraid Schritt für Schritt:
[`unraid-de.md`](unraid-de.md).

Das Image heißt `ghcr.io/krocon/photo-commander` (amd64 und arm64). Selbst bauen im Repository:
`docker build -t ghcr.io/krocon/photo-commander:latest .`

## Schnellstart

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -v /pfad/zu/fotos:/photos:ro \
  -v /pfad/zu/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Dann `http://<server>:8080` öffnen. Mit Compose: [`docker/docker-compose.yml`](../docker/docker-compose.yml).

## Ordner

| Im Container | Inhalt | Zugriff |
|---|---|---|
| `/photos` | deine Fotos; weitere Ordner **darunter** einhängen, z. B. `/photos/scans` | standardmäßig nur lesend (`:ro`); schreibend nur einhängen, wenn `PC_WRITABLE=true` für JSON-Seitendateien aktiv ist (Originale bleiben immer unverändert) |
| `/config` | `settings.json`, optional `keymap.json`, `presets/`, `export-profiles/` und (falls aktiv) `proofing/` | schreibend; **einhängen**, sonst ist alles mit dem Container weg |
| `/config/cache` | Ordnerlisten, Thumbnails (bis 2 GB), verkleinerte Fotos (bis 2 GB) | darf jederzeit gelöscht werden |

- Der Container startet als root nur, um `/config` dem Benutzer `PUID:PGID` zu übergeben. Dann gibt er root endgültig ab
  (`setpriv`, keine neuen Privilegien) und braucht keine zusätzlichen Capabilities. Mit `--user` gestartet läuft er gleich als
  dieser Benutzer; `/config` muss diesem dann schon gehören.
- Gehört der Ordner hinter `/config` jemand anderem, übergibt ihn der Start **mit allem darin** (`chown -R`). Häng dort einen
  eigenen Ordner ein, nie einen mit anderen Daten.
- `PUID:PGID` muss die Fotos lesen dürfen.
- Einstellungen und Cache dürfen nicht in einem Foto-Ordner liegen und umgekehrt. Der Container startet dann nicht.

## Einstellungen (Umgebungsvariablen)

| Variable | Standard im Image | Bedeutung |
|---|---|---|
| `PUID`, `PGID` | `99`, `100` | Benutzer und Gruppe des Servers (Unraid: `nobody:users`; Desktop-Linux meist `1000`, `1000`) |
| `UMASK` | `022` | Rechte neuer Dateien in `/config` |
| `PC_PASSWORD` | – | wenn gesetzt, fragt der Browser danach (Benutzername beliebig) |
| `PC_ALLOWED_HOSTS` | – | weitere Hostnamen, unter denen der Server antwortet, durch Komma getrennt, z. B. `photos.example.com`; `*` schaltet die Prüfung ab |
| `PC_WRITABLE` | `false` | Schreiben von JSON-Seitendateien (`.photo-commander.json`, `<foto>.json`) unter `/photos` erlauben (`true`/`false`/`1`/`0`); erfordert schreibenden Mount für `/photos`. Originaldateien werden niemals verändert |
| `PC_MCP_ENABLED` | `false` | Streamable-HTTP-MCP-Endpunkt unter `POST /mcp` aktivieren (`true`/`false`/`1`/`0`, siehe [`mcp-de.md`](mcp-de.md)) |
| `PC_PROOFING` | `false` | isolierten Kunden-Proofing-Modus unter `/proofing` aktivieren (`true`/`false`/`1`/`0`). Bei `false` liefern `/proofing` und `/api/proofing/*` hart `404` |
| `PC_PROOFING_PASSWORD` | – | **Pflicht**, sobald `PC_PROOFING=true` gesetzt ist (Fail Closed: Container startet sonst nicht). Eigenes HTTP-Basic-Auth-Passwort für Kunden unter `/proofing` |
| `PC_PROOFING_WATERMARK` | – | optionaler Wasserzeichen-Text (bis 80 Zeichen, z. B. `VORSCHAU · Studio`), der serverseitig auf Proofing-Vorschauen eingebrannt wird |
| `PC_PROOFING_ROOTS` | `PC_PHOTOS_ROOTS` | optionale `:`-getrennte Teilmenge von Ordnern unterhalb von `PC_PHOTOS_ROOTS`, die im Proofing sichtbar sind |
| `PC_PHOTOS_ROOTS` | `/photos` | die Foto-Ordner, mehrere durch `:` getrennt |
| `PC_CONFIG_DIR` | `/config` | Einstellungen |
| `PC_CACHE_DIR` | `/config/cache` | Cache |
| `PC_PORT`, `PC_BIND` | `8080`, `0.0.0.0` | Port und Adresse im Container; den Port des Hosts legt `-p` fest |
| `PC_WEB_DIR` | `/app/web` | die gebaute Oberfläche |

Ein falscher Wert beendet den Start mit einer Meldung im Log (`docker logs photo-commander`).

Die Grenzen des Caches (je 1 bis 100 GB für Thumbnails und verkleinerte Fotos) stehen im Einstellungsdialog und gelten für alle
Geräte. Sprache, Farben, Kachelgröße und Sortierung bleiben im Browser, jedes Gerät hat also eigene. In einen anderen Browser
bringst du sie mit „Einstellungen exportieren …“ und „Einstellungen importieren …“ im Einstellungsdialog: Der Browser lädt die
Datei herunter und liest sie, der Server speichert nichts. Die Grenzen des Caches stehen nicht darin. Deine eigenen Kürzel
schon, ein Import im Browser lässt die des Servers aber, wie sie sind; ändere sie in `/config/keymap.json`.

**Speicher**: Das Dekodieren von Bildern ist auf rund 768 MB gleichzeitig begrenzt, dazu kommen höchstens 256 MB für die
eingelesenen Dateien. Ein einzelnes sehr großes Foto kann mehr brauchen. Plane für den Container rund 1,5 GB ein. Wie schnell ein NAS-Prozessor mit einem großen Ordner ist, wurde noch nicht gemessen.

## Zugang und Sicherheit

Der Server ist für das **eigene Netz** gedacht. Ohne `PC_PASSWORD` kann jeder, der ihn erreicht, alle Fotos unter `/photos`
sehen und herunterladen. Häng nur Ordner ein, die du zeigen willst.

Immer eingeschaltet:

- **Standardmäßig nur lesend (`PC_WRITABLE=false`)**: Schreibbefehle liefern `403`, solange `PC_WRITABLE=true` nicht ausdrücklich gesetzt und `/photos` schreibbar eingehängt ist. Auch im Schreibmodus bleiben Original-Fotodateien strikt unveränderlich — geschrieben werden ausschließlich JSON-Seitendateien. Mit `:ro` erzwingt Docker den reinen Lesezugriff zusätzlich auf Betriebssystemebene.
- **Nur Fotos**: Der Server liefert Fotos aus, die er aufgelistet hat, über eine Id, nie über einen Pfad. Ordner außerhalb von
  `/photos` lassen sich nicht öffnen. Links auf Ordner werden nicht verfolgt, Links auf Dateien nur, wenn das Ziel in
  `/photos` liegt.
- **Hostnamen** (gegen DNS-Rebinding): Der Server antwortet auf IP-Adressen, `localhost`, Namen ohne Punkt (`tower`),
  `*.local`, `*.lan`, `*.home`, `*.home.arpa`, `*.internal` und die Namen aus `PC_ALLOWED_HOSTS`. Jeder andere Name bekommt
  `403` mit dem Hinweis, welcher Name fehlt.
- **Fremde Webseiten** können dem Server keine Befehle schicken und deine Fotos nicht einbetten.
- Keine Dateinamen im Log.

**Passwort**: `PC_PASSWORD` schützt alles außer `GET /api/health`. Der Browser schickt es bei jeder Anfrage mit, außerhalb des
eigenen Netzes darum nur über HTTPS nutzen. Eine Sperre nach falschen Versuchen gibt es nicht: Wähle ein langes, zufälliges
Passwort. Benutzerkonten gibt es nicht, das Passwort ist für alle dasselbe.

**HTTPS und Zugriff von außen**: Der Server selbst spricht nur HTTP. Davor gehört ein Reverse Proxy, z. B. Nginx Proxy
Manager:

1. Proxy Host anlegen: Domain `photos.example.com`, Scheme `http`, IP des Servers, Port `8080`.
2. Zertifikat anfordern und „Force SSL“ einschalten.
3. Dem Container `PC_ALLOWED_HOSTS=photos.example.com` und `PC_PASSWORD` geben.

Der Proxy muss den `Host`-Header durchreichen. Ein Unterpfad (`https://example.com/photos/`) wird nicht unterstützt.

### Kunden-Proofing (`PC_PROOFING`)

Wenn Kunden direkt auf deinem NAS Favoriten auswählen und kurze Kommentare hinterlassen sollen, ohne Zugriff auf deine
übrigen Ordner, Originale oder den Editor zu erhalten, aktiviere den isolierten Proofing-Modus:

```bash
docker run -d --name photo-commander -p 8080:8080 \
  -e PUID=1000 -e PGID=1000 \
  -e PC_PASSWORD="dein-fotografen-passwort" \
  -e PC_PROOFING=true \
  -e PC_PROOFING_PASSWORD="separates-kunden-passwort" \
  -e PC_PROOFING_WATERMARK="VORSCHAU · Studio" \
  -e PC_PROOFING_ROOTS="/photos/Kundenshooting-2026" \
  -v /pfad/zu/fotos:/photos:ro \
  -v /pfad/zu/appdata:/config \
  ghcr.io/krocon/photo-commander:latest
```

Sicherheitsgarantien (`A88`):

- **Standardmäßig aus**: Bei `PC_PROOFING=false` antworten `/proofing` und `/api/proofing/*` mit `404`.
- **Pflicht-Passwort (Fail Closed)**: `PC_PROOFING=true` ohne `PC_PROOFING_PASSWORD` bricht den Start sofort ab.
- **Strikte Trennung von Zugängen und Routen**: Proofing nutzt einen eigenen Basic-Auth-Realm (`Photo Commander Proofing`)
  und `PC_PROOFING_PASSWORD`. Kunden-Zugangsdaten werden auf `/api/*`, `/photo/*`, `/download/*` und `/mcp` mit
  `401`/`403` abgewiesen.
- **Nur Vorschauen, keine Originale**: Kunden erhalten ausschließlich skalierte Vorschauen (≤ 1 600 px, ohne EXIF,
  optional mit eingebranntem `PC_PROOFING_WATERMARK`) – keine Originaldateien, kein Editor, keine Dateipfade.
- **Kein Schreiben in `/photos`**: Favoriten, Bewertungen und Kommentare (≤ 500 Zeichen) landen ausschließlich atomar in
  `/config/proofing/<galleryId>.json`. Der Share `/photos` kann dauerhaft schreibgeschützt (`:ro`) bleiben; die
  eingegangenen Kunden-Favoriten lassen sich in der normalen Photo-Commander-Leiste direkt als Filter anzeigen.

## Im Browser anders

| Desktop | Browser |
|---|---|
| beliebigen Ordner im Dialog des Systems wählen | eine Liste der Ordner unter `/photos` |
| „Mit Standard-App öffnen“, „Im Finder / Explorer zeigen“ | „Herunterladen“ |
| `Esc` geht erst vom Zoom auf Einpassen, dann aus dem Vollbild | der Browser verlässt zuerst das Vollbild |

Manche Kürzel gehören dem Browser und erreichen die Seite nie, etwa `Strg/⌘ + W`, `T` und `N`. `Strg/⌘ + Umschalt + P` öffnet
in Firefox ein privates Fenster; die Befehlspalette öffnet sich auch mit `Strg/⌘ + K`.

## Update und Sicherung

- **Update**: das neue Image laden und den Container neu anlegen. Einstellungen und Cache bleiben in `/config`; offene Seiten
  arbeiten weiter.
- **Sicherung**: `/config` ohne `cache/`. Der Cache entsteht neu, wenn er fehlt.

## Ohne Docker

```bash
pnpm install && pnpm build
pnpm server:build
PC_CONFIG_DIR="$HOME/.config/photo-commander-server" \
PC_WEB_DIR="$(echo "$PWD"/dist/*/browser)" \
PC_PHOTOS_ROOTS="$HOME/Pictures" \
  src-tauri/target/release/photo-commander-server      # http://127.0.0.1:8080
```

Ohne `PC_BIND` hört der Server nur auf `127.0.0.1`. `--help` nennt alle Variablen, `--healthcheck` fragt den laufenden Server.

## Wenn etwas nicht geht

| Was du siehst | Grund |
|---|---|
| `403` und ein Hostname | der Name fehlt in `PC_ALLOWED_HOSTS` |
| das Raster ist leer, das Log warnt, ein Ordner sei nicht da | `/photos` ist nicht eingehängt oder das Laufwerk fehlt |
| „Ordner nicht lesbar“ | `PUID:PGID` darf den Ordner nicht lesen |
| der Container stoppt, im Log steht „overlap“ | `/config` liegt in einem Foto-Ordner oder umgekehrt |
| der Container stoppt, im Log steht „cannot be written“ | mit `--user` gestartet, `/config` gehört aber jemand anderem |
