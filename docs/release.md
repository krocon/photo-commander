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
4. Pakete aus dem Entwurf installieren und starten, Release Notes prüfen. Sie entstehen aus den Conventional Commits seit dem
   vorigen Tag (`pnpm release:notes`) und `.github/release-footer.md`.
5. Entwurf veröffentlichen. Erst das startet den Workflow **Docker** mit Push nach ghcr.io.

„Run workflow“ bei **Release** legt ebenfalls nur einen Entwurf an.

## Pakete

| System | Pakete | Gebaut auf |
|---|---|---|
| macOS | `.app`, `.dmg` (Apple Silicon + Intel) | `macos-latest` |
| Windows | `.msi`, `-setup.exe` (NSIS) | `windows-latest` |
| Linux | `.deb`, `.rpm`, `.AppImage` | `ubuntu-22.04` (ältere glibc) |

Die Pakete sind **nicht signiert**. Wie macOS-Zertifikat, Notarisierung und Windows-Zertifikat eingebunden werden, zeigen
`release.yml` und `docs/release.md` in `comic-commander-tauri`; hier ist bewusst noch nichts davon vorbereitet.

## Container-Image

`ghcr.io/krocon/photo-commander` für amd64 und arm64, je auf einem eigenen Runner gebaut und geprüft, dann zu einem Manifest
zusammengefügt.

| Auslöser | Ergebnis |
|---|---|
| Release **veröffentlicht** | Tags `X.Y.Z`, `X.Y`, `X`, `latest` (Version mit Bindestrich, etwa `1.0.0-beta.1`: nur `X.Y.Z`) |
| Actions → **Docker** → Run workflow | bauen und prüfen, kein Push |
| Pull Request, der Image-Quellen ändert | bauen und prüfen, kein Push |

GHCR legt ein neues Paket **privat** an. Nach dem ersten Push einmal: GitHub → Profil → Packages → `photo-commander` → Package
settings → „Change visibility“ auf **public**, und mit dem Repo verknüpfen. Vorher schlägt jedes `docker pull` ohne Anmeldung
fehl.

## Unraid-Vorlage

`docker/unraid-template.xml` bleibt in diesem Repo (Design E20). Nach dem ersten Release ist die Kopie nach
`krocon/unraid-templates` ein eigener Schritt; dann `TemplateURL` und `Icon` anpassen und Screenshots ergänzen. Die Adressen in
der Vorlage gelten nur, solange dieses Repo öffentlich ist und `src-tauri/icons/icon.png` darin liegt.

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
