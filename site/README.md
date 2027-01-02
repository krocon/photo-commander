# Werbeseite krocon.de/products/photo-commander

Eine statische Seite auf Englisch, ohne Build und ohne Bibliotheken. Sie gehört nicht zum Angular-Projekt: `pnpm check`, ESLint,
Prettier und das Docker-Image sehen diesen Ordner nicht an.

| Datei | Inhalt |
|---|---|
| `index.html` | alle Texte und Links, im Kopf der Block `release` mit Version und Dateinamen. Ohne JavaScript ist die Seite vollständig |
| `privacy.html` | Datenschutz der App und des Servers. Die Adresse ist die `PrivacyUrl` des winget-Pakets und muss stabil bleiben |
| `css/site.css` | das ganze Aussehen; Farben als Variablen oben, dunkel und hell |
| `js/theme.js` | läuft vor dem ersten Bild: zuletzt gewähltes Farbschema |
| `js/page.js` | Version und Links aus dem Block `release`, System des Besuchers, Kopieren, Lineal und Abschnittsnamen am rechten Rand |
| `fonts/` | Archivo, Inter, Geist Mono (nur lateinische Zeichen) mit ihren Lizenztexten |
| `img/` | Bilder der App (`shots.mjs`), Symbole, `og.png`; `img/family/` die anderen Produkte |
| `tools/` | erzeugt die Demo-Fotos und die Bilder, gehört **nicht** auf den Webspace |

## Hochladen

Die Seite kommt über das Astro-Projekt von krocon.de auf den Webspace: Alles unter dessen `public/` wird veröffentlicht. Nach
**jeder** Änderung hier dorthin abgleichen, ohne `README.md` und `tools/`. Im Wurzelordner von Photo Commander:

```bash
rsync -a --delete --exclude README.md --exclude tools --exclude .DS_Store site/ ../astro-krocon-de/public/products/photo-commander/
```

`--delete` räumt nur in diesem einen Ordner auf; geändert wird immer hier, nie dort. Committet und veröffentlicht wird im
Astro-Projekt von Hand. Alle Pfade in der Seite sind relativ, Serverlogik gibt es keine.

Lokal ansehen: `python3 -m http.server 4899 --bind 127.0.0.1 --directory site`, dann <http://127.0.0.1:4899/>.

## Bei jedem Release prüfen

- **Erst veröffentlichen, dann hochladen.** Die Download-Links zeigen auf `releases/download/v<Version>/…` und gehen erst, wenn
  das GitHub-Release kein Entwurf mehr ist. Auch das Image auf ghcr.io entsteht erst beim
  Veröffentlichen.
- **Version:** im Block `release` in `index.html`. Das Skript setzt sie in alle Links und Texte ein. Für Besucher ohne JavaScript
  steht sie noch einmal in den Links: die alte Nummer in `index.html` überall ersetzen, dann passt beides.
- **Dateinamen:** Sie folgen dem Muster von Tauri; GitHub macht aus dem Leerzeichen in „Photo Commander“ einen Punkt. Mit den
  echten Namen vergleichen und jeden Link einmal aufrufen:

  ```bash
  gh release view -R krocon/photo-commander --json assets --jq '.assets[].name'
  grep -o 'https://github.com/krocon/photo-commander/releases/download/[^"]*' site/index.html | sort -u |
    while read -r u; do echo "$(curl -sIL -o /dev/null -w '%{http_code}' "$u") $u"; done
  ```

- **Signierung:** Unter „Version …“ steht, dass die macOS-App signiert und von Apple notarisiert ist (der Release-Workflow
  prüft das und schlägt sonst fehl) und dass die Pakete für Windows und Linux nicht signiert sind und noch niemand sie von
  Hand ausprobiert hat: streichen, sobald es nicht mehr stimmt.
- **Docker:** Der Befehl muss zu `docs/server.md` passen.
- **Aussagen:** RAW, Formate, 250.000 Fotos, Systemversionen – was hier steht, muss auch in der README stehen.
- **Datenschutz:** Ändert sich, was App oder Server speichern, löschen oder im Netz tun, `privacy.html` samt Datum mitziehen.

## Texte ändern

Direkt in `index.html`. Originale bleiben absolut unveränderlich (Tagging, Bearbeitung, Masken und Varianten laufen
ausschließlich über offene JSON-Seitendateien; Server und MCP sind ab Werk Read-Only). Das Akzentwort
einer Überschrift steht in `<span class="accent">`, der Name eines Abschnitts am rechten Rand in `data-name` der `<section>`.

## Bilder erneuern

**Nie mit eigenen Fotos:** Die Bilder werden veröffentlicht. `tools/demo-photos.py` rendert dafür 35 Fotos, die es nicht gibt
(Blender 5, Cycles; ohne fremdes Material, mit EXIF einer erfundenen Kamera „Krocon X1“, ohne GPS). Das dauert auf einem
M-Serie-Mac knapp eine Stunde. Die Fotos gehören nicht ins Repo.

```bash
/Applications/Blender.app/Contents/MacOS/Blender -b --factory-startup \
  -P site/tools/demo-photos.py -- --out /tmp/pc-demo/photos      # --only sea-of-fog,tulips  --preview

pnpm build && pnpm server:build
mkdir -p /tmp/pc-demo/config
PC_CONFIG_DIR=/tmp/pc-demo/config PC_PHOTOS_ROOTS=/tmp/pc-demo/photos PC_PORT=4898 \
  PC_WEB_DIR="$PWD/dist/photo-commander/browser" src-tauri/target/release/photo-commander-server

node site/tools/shots.mjs http://127.0.0.1:4898/ site/img        # im zweiten Terminal
```

- `shots.mjs <URL> <Ordner> [--only library,light] [--png]` startet ein eigenes Chrome ohne Fenster und schreibt je Bild
  `<name>.webp` (2560 px) und `<name>-1280.webp`, dazu `og.png`. Es braucht `cwebp` und `magick`; ein anderes Chrome nennt die
  Variable `CHROME`. Welche Fotos ausgewählt sind, steht im Skript bei den Szenen.
- Die Szenen: `library`, `edit-panel`, `portrait-studio`, `masks-retouch`, `light`, `focus`, `shortcuts`, `phone`.
- `img/portrait/`: 4 echte Vorher-/Nachher-Paare (`cafe`, `closeup`, `outdoor`, `glasses`), gerendert über die Rust-/WebGL2-Porträt-Pipeline von Photo Commander auf rein synthetischen Porträts.
- `img/family/`: je Produkt ein Bild (800 × 500) und das Symbol, übernommen aus den `site/`-Ordnern der anderen Projekte (inkl. Tool Commander). Bei Comic
  Commander nur die selbst gezeichneten Comics verwenden.

## Hinweise

- **Datenschutz der Webseite:** keine Cookies, keine Tracker, keine Anfragen an fremde Server. `js/theme.js` merkt sich nur das gewählte
  Farbschema im `localStorage`. Die Links zum Teilen sind einfache Links und laden vorher nichts. Impressum:
  Link im Fuß auf `https://krocon.de/#imprint`.
- **Open-Graph-Bild:** `https://krocon.de/products/photo-commander/img/og.png`. Liegt die Seite woanders, `canonical`, `og:url`
  und `og:image` im Kopf anpassen, ebenso die Adresse in den Links zum Teilen.
- **Marken:** Der englische Satz zu Unraid® im Fuß bleibt wörtlich, wie er ist.
- **Schriften:** Archivo, Inter und Geist Mono stehen unter der SIL Open Font License 1.1 (`fonts/OFL-*.txt`). Die Dateien sind
  unverändert aus den npm-Paketen `@fontsource-variable/archivo` (mit Breitenachse), `/inter` und `/geist-mono`, je Version 6.0.2.
  Die Lizenztexte müssen mit hochgeladen werden.
