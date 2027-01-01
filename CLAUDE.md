# CLAUDE.md – Photo Commander

Schneller Foto-Betrachter und nicht-destruktiver Foto-Manager mit **absolutem Original-Schutz**: Ordner als Raster, Großansicht, Infos, Tagging über offene JSON-Seitendateien. **Ein Kern, zwei Hüllen**: Tauri-2-App
(macOS, Windows, Linux) und axum-Server für Docker/Unraid; eine Angular-Oberfläche für beide.
Autor: Marc Kronberg · https://github.com/krocon/photo-commander · MIT

Nachschlagen: Entscheidungen `docs/architecture.md` (A1–A51, A61–A62), `prompts/001-mvp.design.md` (E1–E20) und `prompts/002-lightroom-evolution.design.md` (A46–A62, E21–E34); im Code stehen nur die
Kürzel. Betrieb `docs/server.md`, `docs/unraid.md`, Release `docs/release.md`.

## Regeln, die immer gelten

- **Originale sind absolut unveränderlich (A46)**: keine Original-Fotodatei wird jemals geändert, überschrieben, umbenannt oder gelöscht. Schreiben im Foto-Ordner ist statisch (geprüft durch `write_guard.rs`) ausschließlich über `sidecar_store.rs` (`.photo-commander.json`, `<foto>.json` / `<foto>.<nn>.json`) erlaubt (und im Server standardmäßig durch `PC_WRITABLE=false` gesperrt, A47). Einstellungen und Cache liegen weiterhin nur im App-Ordner (Docker: `/config`).
- **Keine Dateipfade in URLs.** Bilder gibt es nur über `<scan>.<photo>.<größe>` für Fotos, die ein Scan gelistet hat.
- `invoke()` und `Channel` nur in `core/backend/call.ts`, `fetch()` nur in `core/backend/http.ts`; Stores und Komponenten kennen
  nur die `*Api`-Fassaden.
- Pfade sind im Frontend undurchsichtig: nicht zerlegen, nicht zusammensetzen, nicht normalisieren.
- Dateinamen sind fremde Daten: `textContent`, nie `innerHTML`; nie ins Server-Log.
- Fremde Bilddateien sind feindlich: Grenzen, `catch_unwind`, Prüfung der ersten Bytes. Keine externen Programme.
- DTOs in `src-tauri/src/model.rs` und `core/**/**.models.ts` gehören zusammen: Änderungen immer auf beiden Seiten.
- Farben, Schriften, Abstände nur als Token in `src/styles.css`, jedes neue Token in jedem Schema.
- Jeder sichtbare Text steht in einem Katalog `*-texts.ts` + `*-texts.de.ts`. Jede Funktion ist eine Aktion im
  `action-catalog.ts` und per Tastatur erreichbar.
- `src-tauri/vendor/craft` nie von Hand ändern, nur über `pnpm vendor:craft` (`src-tauri/vendor/craft/SOURCE.md`).
- Nach jeder Änderung an `site/` die Seite nach `../astro-krocon-de/public/products/photo-commander` abgleichen (Befehl unten);
  nur dieser eine Ordner, im Astro-Repo nichts committen oder pushen.
- Push nur nach ausdrücklicher Freigabe, nie `--force`. Conventional Commits.

## Befehle (pnpm 10, Node ≥ 22.22.3, Rust ≥ 1.95)

| Zweck | Befehl |
|---|---|
| App starten | `pnpm tauri dev` (Dev-Server auf Port 1440) |
| Alles prüfen | `pnpm check` |
| Frontend | `pnpm test`, `pnpm lint`, `pnpm format`, `pnpm build` |
| Rust | `pnpm rust:test`, `pnpm rust:lint`, `pnpm rust:server` (Kern ohne `desktop`), `pnpm rust:fmt` |
| Server bauen | `pnpm server:build` → `src-tauri/target/release/photo-commander-server` |
| Container | `docker build -t photo-commander:dev .`, dann `docker/smoke-test.sh photo-commander:dev` |
| Lizenzhinweise | `pnpm notices` nach jeder Änderung an Abhängigkeiten |
| Promo-Seite abgleichen | `rsync -a --delete --exclude README.md --exclude tools --exclude .DS_Store site/ ../astro-krocon-de/public/products/photo-commander/` |

## Aufbau

```
src/app/app.*            Raster aus Leisten, Baum, Kacheln, Inspector; Großansicht liegt darüber (A31)
src/app/core/            backend (Transport), actions (Katalog, Keymaps, Dispatcher), settings, i18n, theme, library, photos
src/app/features/        shell, library, photos, grid, inspector, viewer, menus, help, settings
src/app/shared/          Dialog, Icons, Meldungen, Aktionsknopf
src/testing/             Attrappen aller Fassaden, `fakes()` und `openWith()` in setup.ts
src-tauri/src/           Kern `pc_lib` und die Tauri-Hülle (Feature `desktop`)
src-tauri/src/image/     Decoder, Pools, Disk-Cache, EXIF
src-tauri/server/        HTTP-Hülle (Feature `desktop` aus)
src-tauri/vendor/craft/  Kopie der Decoder aus storytold/craft-libs
site/                    Werbeseite für krocon.de, statisch, ohne Build (site/README.md)
```

## Angular

Zoneless, Signals, OnPush, Standalone, `inject()`; Zustand in Root-Stores (`LibraryStore`, `PhotosStore`, `ViewerStore`,
`LayoutStore`, `SettingsStore`). Der Cursor ist ein Schlüssel im `PhotosStore` (A30): Raster und Großansicht folgen ihm.
`PhotoEntry`-Objekte behalten ihre Identität, sonst zeichnet die Table Kacheln neu.
