# Release und Distribution

> Tags, Veröffentlichung und Signierung nur mit Marcs ausdrücklicher Freigabe. Aufbau wie in `comic-commander-tauri`.

## Version: eine Quelle

| Datei | Version |
|---|---|
| `package.json` | **Quelle** (`"version"`) |
| `src-tauri/tauri.conf.json` | `"version": "../package.json"`, Tauri liest sie dort |
| `src-tauri/Cargo.toml`, `src-tauri/server/Cargo.toml`, `src-tauri/Cargo.lock` | Kopie, gesetzt von `scripts/version.mjs` |

```bash
pnpm version:set 0.2.0      # schreibt alle Dateien, kein Commit, kein Tag
pnpm version:check          # Teil von `pnpm check` und aller Workflows
```

## Ablauf

1. `main` ist grün (Workflow **CI**), dazu einmal Actions → **Docker** → Run workflow: baut das Image für amd64 und arm64 und
   prüft es mit `docker/smoke-test.sh`, veröffentlicht nichts.
2. `pnpm version:set X.Y.Z`, `pnpm notices`, `pnpm check`, Commit `chore: release X.Y.Z`, pushen.
3. Tag pushen: `git tag vX.Y.Z && git push origin vX.Y.Z`. Der Workflow **Release** prüft, dass Tag und `package.json`
   übereinstimmen, baut auf macOS, Windows und Linux und legt einen **Entwurf** an (Versionen `0.x` als Pre-release).
4. Pakete aus dem Entwurf installieren und starten, Release Notes prüfen. Der Text ist `.github/release-notes/X.Y.Z.md`, wenn
   es die Datei gibt, sonst entsteht er aus den Conventional Commits seit dem vorigen Tag (`pnpm release:notes`); dazu kommt
   `.github/release-footer.md`.
5. Entwurf veröffentlichen. Das startet den Workflow **Docker** mit Push nach ghcr.io. Soll das Image früher heraus als die
   Desktop-Pakete: Actions → **Docker** → Run workflow mit Haken bei „Publish“.

„Run workflow“ bei **Release** legt ebenfalls nur einen Entwurf an.

## Pakete

| System | Pakete | Gebaut auf |
|---|---|---|
| macOS | `.app`, `.dmg` (Apple Silicon + Intel) | `macos-26-intel` |
| Windows | `.msi`, `-setup.exe` (NSIS) | `windows-latest` |
| Linux | `.deb`, `.rpm`, `.AppImage` | `ubuntu-22.04` (ältere glibc) |

## winget

Manifeste und Ablauf je Version: [`distribution/winget/`](../distribution/winget/README.md). Erst nach dem Veröffentlichen des
Releases, weil winget die Pakete von dort lädt.

## Signierung

| System | Stand |
|---|---|
| macOS | Developer ID und Notarisierung durch Apple, sobald die sechs Secrets gesetzt sind; ohne sie baut der Workflow unsigniert |
| Windows, Linux | nicht signiert. Wie ein Windows-Zertifikat eingebunden wird, zeigt `release.yml` in `comic-commander-tauri` |

Alles wie in `files-and-folders-tauri` (Anleitung zu Zertifikat und API-Schlüssel: dort `docs/macos-signing.md`).
`tauri.conf.json` enthält nichts Geheimes: `hardenedRuntime` ist an, `signingIdentity` bleibt `null`, die Identität kommt aus der
Umgebung. Entitlements braucht die App keine: Sie startet keine fremden Programme außer über `open`, und das JIT der Web-Ansicht
läuft in Apples eigenem Prozess.

Secrets im Repo: `APPLE_CERTIFICATE` (`.p12`, Base64), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
`APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_PRIVATE_KEY` (Inhalt der `.p8`). Marcs Skript setzt alle sechs; es fragt nach dem
Passwort der `.p12`:

```bash
bash ../set-apple-signing-secrets.sh photo-commander
```

Der Workflow prüft danach selbst mit `codesign`, `stapler` und `spctl`, ob Gatekeeper die App annimmt, und schlägt sonst fehl. Die
Release Notes sagen je nach Secrets, ob die macOS-App signiert ist.

Lokal signieren (Zertifikat im Schlüsselbund, ohne Notarisierung):

```bash
APPLE_SIGNING_IDENTITY="Developer ID Application" pnpm tauri:build:mac:local
```

## Container-Image

`ghcr.io/krocon/photo-commander` für amd64 und arm64, je auf einem eigenen Runner gebaut und geprüft, dann zu einem Manifest
zusammengefügt.

| Auslöser | Ergebnis |
|---|---|
| Release **veröffentlicht** | Tags `X.Y.Z`, `X.Y`, `X`, `latest` (Version mit Bindestrich, etwa `1.0.0-beta.1`: nur `X.Y.Z`) |
| Actions → **Docker** → Run workflow | bauen und prüfen, kein Push |
| … mit Haken bei „Publish“ | wie ein veröffentlichtes Release, mit der Version aus `package.json` |
| Pull Request, der Image-Quellen ändert | bauen und prüfen, kein Push |

GHCR legt ein neues Paket **privat** an. Nach dem ersten Push einmal: GitHub → Profil → Packages → `photo-commander` → Package
settings → „Change visibility“ auf **public**, und mit dem Repo verknüpfen. Vorher schlägt jedes `docker pull` ohne Anmeldung
fehl.

## Unraid-Vorlage

Der Store (Community Apps) liest [`krocon/unraid-templates`](https://github.com/krocon/unraid-templates) alle paar Stunden von
selbst neu ein; dort liegt die gültige Vorlage unter `templates/photo-commander.xml`, Symbol und Bilder unter
`images/photo-commander/`. `docker/unraid-template.xml` hier ist eine Kopie davon (Design E20): Änderungen an beiden Stellen
machen. Die Vorlage zeigt immer auf `latest`, ein Release braucht dort also nichts. Neues Logo oder neue Screenshots müssen
von Hand hinüber.

Der Host-Port ist mit `8100` vorbelegt, weil Comic Commander `8080` und Files and Folders `8090` nehmen.

## Logo und App-Symbole

Eine Kamerablende, in der Öffnung die Sonne. Alle Fassungen haben dieselbe Form; geändert wird immer zuerst das SVG:

| Quelle | Daraus |
|---|---|
| `public/logo.svg` (fast randlos) | Web-Oberfläche, Info-Dialog, `public/favicon.png`; `128x128*.png`, `icon.png` (für Unraid auf 256 px verkleinert) und `icon.ico` ab 48 px; Kopie in `site/img` |
| `src-tauri/icons/svg/small.svg` (breitere Fugen) | `32x32.png` und `icon.ico` bis 32 px |
| `src-tauri/icons/svg/macos.svg` (824 von 1024, Apples Raster) | `icon.icns` ab 64 px |
| `src-tauri/icons/svg/macos-small.svg` | `icon.icns` mit 16 und 32 px |

## Lizenzhinweise

`THIRD-PARTY-NOTICES.txt` liegt im Image unter `/app/` und in jedem Paket (`bundle.resources`). `pnpm notices` erzeugt sie aus
`cargo metadata` und `pnpm licenses list --prod`:

- alle Rust-Crates über normale Abhängigkeiten, für alle Zielplattformen (also eher zu viel als zu wenig),
- die kopierten Decoder aus `src-tauri/vendor/craft` mit den Lizenztexten und dem `NOTICE` von craft-libs. Darin stehen die
  Fogra-Quellenangabe für die Farbdaten in `craft-cms` und die Herkunft der gepatchten `jxl-*`-Crates,
- `jpeg-encoder` mit den Bedingungen der Independent JPEG Group; der verlangte Satz steht am Anfang der Datei und in der
  README,
- alle npm-Laufzeitpakete.

**Nach jeder Änderung an Abhängigkeiten oder an der Kopie `pnpm notices` ausführen** und die Datei mit committen; `pnpm check`
und der Release-Workflow prüfen das. Kommen Schriften, Icons oder andere Dateien Dritter ins Frontend, die kein npm-Paket sind,
muss `scripts/notices.mjs` sie zusätzlich aufnehmen.
