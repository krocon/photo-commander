# Prompt 004 (M2): Mehrere Entwicklungen (Varianten) & Mehrfachauswahl

> **Meilenstein 2** aus [`002-lightroom-evolution.plan.md`](002-lightroom-evolution.plan.md).
> **Voraussetzung:** M1 (`003-sidecars-and-tagging`) ist abgeschlossen und auf `main`.
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `prompts/002-lightroom-evolution.design.md` (`A48–A49`, `A61–A62`, `E24–E26`, §3, §5, §6)
> - Bestandscode: `src-tauri/src/{sidecar,sidecar_store,scan,scan_hub,scan_cache,photo_registry,model,app,commands}.rs`, `src/app/features/photos/photos.store.ts`, `src/app/features/grid/{photo-grid,uniform-tiles,justified-tiles,tile-renderer,justified-renderer}.ts`, `src/app/features/shell/{status-bar,esc-step}.ts`.

---

## 1. Ziel

Ermögliche mehrere unabhängige Entwicklungen (Varianten) pro Original-Foto über eigene Seitendateien (`DSC01510.ARW.01.json`, `DSC01510.ARW.02.json`, …), zeige sie sauber im Raster (standardmäßig als eigene Kacheln nebeneinander + optionaler Stapel-Modus) und ergänze eine ergonomische Mehrfachauswahl im Raster inkl. Batch-Tagging.

**Nicht in diesem Meilenstein:**
- Bildbearbeitungs-Algorithmen & Editor-UI → M3 (`005`) & M4 (`006`).
- Batch-Entwicklung / Export → M5 (`007`) (baut direkt auf der hier gebauten Mehrfachauswahl auf!).

---

## 2. Anforderungen im Detail

### 2.1 Varianten-Modell & Dateikonvention (`A49`, `E24`)

1. **Dateinamen:**
   - Basis-Foto: `DSC01510.ARW` (optionale Basis-Seitendatei `DSC01510.ARW.json`, `variant: null`).
   - Varianten: `DSC01510.ARW.01.json`, `DSC01510.ARW.02.json`, …, `DSC01510.ARW.99.json`, `DSC01510.ARW.100.json` (Regex für Variant-ID: `^[0-9]{2,4}$`).
   - Nächste freie Nummer wird deterministisch bestimmt (`01`, `02`, …; kleinste freie zweistellige Zahl oder `max + 1` → **wähle `max + 1` mit mindestens 2 Ziffern**, damit alte Nummern nach Löschen nicht verwirrend wiederverwendet werden, und führende Nullen sauber sortieren).
   - Optionaler menschenlesbarer Name im JSON-Feld `label` (max. 80 Zeichen, z. B. `"S/W 16:9"`).
2. **Stabile IDs (`A49`):**
   - `scan::photo_id(path)` unverändert für Basis-Fotos (`variant: None`).
   - `scan::variant_id(path, variant)` = erste 16 Hex-Zeichen von `SHA-256(path_bytes + b"\0" + variant.as_bytes())`.
   - `PhotoEntry` in `model.rs` & `photos.models.ts` erweitern um:
     - `sourceId: string` (Basis-`photo_id`)
     - `variant: string | null` (`null` für Basis, `"01"` etc. für Variante)
     - `variantLabel?: string`
     - `editHash?: string` (vorbereitet für M3)
   - `PhotoRegistry` (`photo_registry.rs`):
     - Speichert pro Eintrag `(rel, variant, format, size, modified_ms)` und prüft die ID gegen `photo_id` bzw. `variant_id` (weiterhin manipulationssicher gegen verfälschte Scan-Caches!).
     - `PhotoSource` enthält optional `sidecar_path: Option<PathBuf>` und `variant: Option<String>`.
     - `open_photo` / `photo_file` liefern für Varianten weiterhin die Originaldatei (Originale bleiben unverändert!).
     - **Achtung `read_metadata` (`meta_hub.rs`):** EXIF/Maße gehören zur Originaldatei (`sourceId`) – für Varianten wird die Datei nicht doppelt ausgelesen, sondern die Metadaten von `sourceId` geteilt!

### 2.2 Scanner & Sidecar-Store für Varianten

1. **Scanner (`scan.rs`):**
   - Erkennt im `read_dir` neben Fotos auch alle `<foto>.<nn>.json`, deren zugehöriges `<foto>` im selben Ordner existiert.
   - Verwaiste `<foto>.<nn>.json` ohne Originaldatei werden sicher ignoriert (niemals gelöscht!).
   - Erzeugt für jede erkannte Variante einen eigenen `PhotoEntry` (mit identischem `size`/`modified_ms` des Originals, eigenem `id = variant_id`, `sourceId = photo_id`, `variant = Some(nn)`, `rel = <rel_des_originals>`).
   - `counts` (Foto-Zahl im Ordnerbaum) zählt weiterhin die **Original-Fotos** (oder dokumentiert klar: „Fotos = Originale“; Baumzahlen springen nicht unerwartet durch virtuelle Kopien).
   - Hybrid-Sync mit `.photo-commander.json`: Schlüssel der Variante im Ordner-Index ist der exakte Sidecar-Dateiname `"DSC01510.ARW.01.json"` (inkl. `label` und `tags`).
2. **Neue Commands (`AppCore`, `commands.rs`, `lib.rs`, `server/src/api.rs`):**
   - `create_variant(scanId, sourcePhotoId, fromPhotoId?: string, label?: string) -> { entry: PhotoEntry, state: ItemState }`
     - Legt atomar `<foto>.<nn>.json` an (kopiert `ops` und optional `tags` aus `fromPhotoId`, falls angegeben, sonst leere `ops`), aktualisiert `.photo-commander.json` und registriert die neue Variante sofort in `PhotoRegistry` (kein voller Rescan nötig!).
   - `rename_variant(scanId, photoId, label: string | null) -> ItemState`
     - Aktualisiert `label` in `<foto>.<nn>.json` und `.photo-commander.json`.
   - `delete_variant(scanId, photoId) -> void`
     - Löscht **ausschließlich** eine Varianten-Seitendatei `<foto>.<nn>.json` (lehnt Basis-Fotos mit `FsErrorCode::InvalidPath` oder `FsErrorCode::UnknownVariant` ab — ein Original kann hierüber niemals gelöscht werden!) und entfernt ihren Eintrag aus `.photo-commander.json` und `PhotoRegistry`.
   - Alle drei Commands prüfen `self.writable` (`403 read_only` im Read-Only-Server).
   - Neue Fehlercodes in `error.rs` & `fs-error.ts`: `UnknownVariant` (404), `VariantExists` (409).

### 2.3 Frontend: Varianten-Anzeige & Stapel-Modus (`E25`)

1. **Sortierung (`photo-order.ts`):**
   - Varianten bleiben in jeder Sortierreihenfolge (`name`, `taken`, `modified`, `size`, `rating`) **direkt hinter ihrem Original** gruppiert (aufsteigend nach Varianten-Nummer `01`, `02`, …), außer der Nutzer filtert z. B. nach Sternen so, dass nur die Variante den Filter erfüllt (dann erscheint die Variante allein!).
2. **Kachel-Badge & Stapel-Modus (`grid.stackVariants`, Taste `V`):**
   - Neue Einstellung `grid.stackVariants` (`bool`, Default `false`) in `settings-schema.json`.
   - **Standard (`false`):** Jede Variante ist eine eigene Kachel direkt neben dem Original. Oben links/rechts erscheint ein klares Varianten-Badge (z. B. `v01` oder das Kurz-Label).
   - **Stapel-Modus (`true`):** Reine Hilfslogik in `features/grid/variant-stack.ts` fasst Basis + Varianten eines `sourceId` zu einer Stapel-Kachel zusammen (zeigt Zähler-Badge z. B. `1/3` bzw. `+2`). Per Klick auf das Stapel-Badge oder Taste `Enter`/Kontextmenü lässt sich ein einzelner Stapel temporär aufklappen/zuklappen.
   - `PhotosStore` integriert `createVariant`, `renameVariant`, `deleteVariant` ohne Voll-Rescan (fügt neuen `PhotoEntry` direkt ein und setzt optional den Cursor darauf).
3. **UI-Einstiegspunkte:**
   - Kontextmenü auf Foto (Raster & Großansicht) + Befehlspalette + Taste `Mod+Shift+N`:
     - „Neue Entwicklung (Variante) anlegen“
     - „Entwicklung duplizieren“ (kopiert aktuelle Variante)
     - Auf Varianten zusätzlich: „Variante umbenennen…“ (kleiner Dialog) und „Variante löschen…“ (mit Bestätigungsdialog, stellt klar: *„Nur die Seitendatei wird gelöscht, das Original bleibt erhalten“*).
   - Inspector zeigt bei Varianten einen klaren Hinweis („Variante 01 · S/W 16:9 · Basis: DSC01510.ARW“) samt Umbenennen-Knopf.

### 2.4 Frontend: Mehrfachauswahl im Raster (`E26`)

1. **`SelectionStore` (`src/app/features/photos/selection.store.ts`):**
   - Hält `selectedIds: ReadonlySet<string>` (nur Foto-/Varianten-IDs, nie Ordner-Kacheln!) und `anchorId: string | null`.
   - Bereinigt sich automatisch bei Ordnerwechsel oder wenn gewählte Fotos aus `visible()` herausgefiltert werden (oder klare Regel: Auswahl bleibt auf sichtbare IDs begrenzt).
   - `effectiveTargetIds()`: gibt alle ausgewählten IDs zurück, wenn `selectedIds.size > 0`, sonst `[currentPhoto.id]` (falls ein Foto den Cursor hat).
2. **Interaktion im Raster (`uniform-tiles.ts`, `justified-tiles.ts`, `photo-grid.ts`):**
   - Normaler `Click`: setzt Cursor, leert Mehrfachauswahl (oder setzt Auswahl auf dieses 1 Element).
   - `Mod+Click` (`Cmd+Click` macOS / `Ctrl+Click` Win/Linux): toggelt das angeklickte Foto in der Auswahl.
   - `Shift+Click`: wählt alle sichtbaren Fotos zwischen `anchorId` (oder bisherigem Cursor) und geklicktem Foto aus.
   - Tastatur:
     - `Shift+Arrow*` im Raster erweitert Auswahl (wo mit GuiExpert-Table sauber kompatibel, sonst dokumentiert + `Mod+Space` zum Toggeln der aktuellen Kachel).
     - `Mod+A`: wählt alle sichtbaren Fotos (`photos.selectAll`).
     - `Mod+D`: hebt Auswahl auf (`photos.clearSelection`).
     - `Esc`-Kette (`esc-step.ts`): Mehrfachauswahl aufheben **vor** „Filter leeren“!
3. **Visuelles Feedback & Batch-Tagging:**
   - Ausgewählte Kacheln erhalten eine klare, themenfähige Auswahl-Markierung (Token `--pc-selected-ring` / `--pc-selected-bg` + kleines Häkchen-Badge, unterscheidbar vom Cursor-Rahmen!).
   - Statusleiste zeigt bei aktiver Mehrfachauswahl z. B. `12 von 130 ausgewählt` + Schnell-Knopf „Auswahl aufheben“.
   - **Tagging wirkt auf die Auswahl:** Drückt der Nutzer `5`, `6`–`9` oder `X` bei 12 ausgewählten Fotos, ruft `PhotosStore` `set_tags` in einem einzigen Batch-Aufruf für alle 12 IDs auf (und meldet per Live-Region/Notice „12 Fotos mit 5 Sternen bewertet“).

---

## 3. Pflicht-Tests & Akzeptanzkriterien

1. **Rust:**
   - `sidecar.rs` / `sidecar_store.rs`: Erstellen, Umbenennen, Löschen von `.01.json`, `.02.json`; Nummerierung (`01`, `02`, nach Löschen von `01` kommt `03`); Löschen eines Basis-Fotos schlägt hart fehl; verwaiste `.01.json` ohne Original werden sicher ignoriert.
   - `photo_registry.rs`: `variant_id`-Verifikation (manipulierter Scan-Cache wird abgelehnt), `read_metadata` liest Original nicht mehrfach.
   - `app.rs` & `server/src/api.rs`: Vollständiger Varianten-Lebenszyklus auf Desktop & Server (`PC_WRITABLE=false` → 403, `PC_WRITABLE=true` → 200); Originaldatei bleibt bit-identisch.
2. **Frontend:**
   - `variant-stack.spec.ts` (Stapeln, Aufklappen, Filter auf nur eine Variante).
   - `photo-order.spec.ts` (Varianten kleben am Original in jeder Sortierung).
   - `selection.store.spec.ts` (Click, Mod+Click, Shift+Click-Bereich, Mod+A, Esc, Batch-Tagging auf Auswahl).
   - `esc-step.spec.ts` (neue Stufe „Auswahl aufheben“), `keymap.spec.ts`, Kontrast-Spec, i18n-Specs.
3. **Abschluss-Gate:** `pnpm check` grün; Conventional Commit (z. B. `feat(variants): multiple development sidecars, stacking and grid multi-select`). Kein `git push`.
