# Prompt 006 (M4): Editor-Oberfläche, WebGL2-Live-Vorschau & Aktionskette

> **Meilenstein 4** aus [`002-lightroom-evolution.plan.md`](002-lightroom-evolution.plan.md).
> **Voraussetzung:** M2 (`004`) und M3 (`005`) sind abgeschlossen und auf `main`.
> **Pflichtlektüre vor dem Start:**
> - `CLAUDE.md`
> - `prompts/002-lightroom-evolution.design.md` (`A52`, `A54`, `E28–E31`, §4, §5, §6)
> - `tests/edit-vectors.json` (aus M3!)
> - Bestandscode: `src/app/features/viewer/{viewer,viewer-stage,viewer-images,viewer.store}.ts`, `src/app/features/inspector/{inspector,histogram,histogram-math}.ts`, `src/app/features/shell/{layout.store,esc-step}.ts`, `src/app/core/sidecar/*`, `src/app/core/actions/*`.

---

## 1. Ziel

Baue den interaktiven, nicht-destruktiven Foto-Editor direkt in die Großansicht ein: flüssige 60-fps-Live-Vorschau über WebGL2 (mit Canvas2D-Fallback, pixelgenau gegen `tests/edit-vectors.json` geprüft), klares Regler-Panel, interaktive Farbkurven, Zuschnitt/Begradigen auf der Bühne, Vorher/Nachher-Vergleich, Live-Histogramm und das **Aktionskette-Panel**, in dem jede Aktion – auch mittendrin – gelöscht, deaktiviert, bearbeitet oder verschoben werden kann.

**Nicht in diesem Meilenstein:**
- Copy/Paste von Bearbeitungen auf mehrere Fotos, Presets & Exportieren → M5 (`007`).
- MCP-Server → M6 (`008`).

---

## 2. Anforderungen im Detail

### 2.1 Live-Rendering-Engine im Frontend (`src/app/features/editor/`, `A54`)

1. **`edit-math.ts`** (reines TypeScript, zero DOM):
   - Exakte Implementierung derselben Formeln wie `src-tauri/src/image/edit/`:
     - sRGB ↔ Linear, `whiteBalance`, `exposure`, `brightness`, `contrast`, `highlights`, `shadows`, `whites`, `blacks`, `saturation`, `vibrance`, `monochrome`, Fritsch-Carlson-Kurven-LUT (`1024` Einträge), `rotate`, `flip`, `crop`, `sharpen`.
   - **`edit-math.spec.ts` prüft `tests/edit-vectors.json`**: Jeder Vektor aus M3 muss mit max. Abweichung `≤ 1/255` übereinstimmen!
2. **`gl-pipeline.ts` (WebGL2) & `canvas-pipeline.ts` (Canvas2D-Fallback):**
   - Lädt einmalig das unbearbeitete Arbeitsbild (`1600u` bzw. `2560u` über `ImagesApi` mit `crossOrigin="anonymous"`, `A36`) als Textur.
   - Führt die **exakte Aktionskette in Array-Reihenfolge** aus (Multi-Pass über zwei Ping-Pong-Framebuffers, wenn Geometrie/Sharpen zwischen Farb-Ops liegen; Single-Pass für aufeinanderfolgende Farb-Ops; 1D-Kurven-LUT als `R32F` / `RGBA8`-Textur).
   - Zielzeit: `< 4 ms` pro Frame bei 2560 px auf Desktop-GPU (60 fps beim Ziehen von Reglern & Kurvenpunkten!).
   - Sauberes `dispose()` aller GL-Ressourcen (`deleteTexture`, `deleteFramebuffer`, `deleteProgram`, `webglcontextlost`-Handling).
   - Automatischer Fallback auf `canvas-pipeline.ts` (nutzt `edit-math.ts` auf skalierter Arbeitskopie), falls WebGL2 nicht verfügbar ist (z. B. in Vitest/jsdom oder ohne GPU).
3. **Live-Histogramm (`inspector/histogram.ts`):**
   - Im Editor-Modus liest das RGB-Histogramm (gedrosselt auf ~15 fps beim Ziehen) direkt aus dem aktuellen gerenderten Editor-Canvas (bzw. einem 256-px-Downsample-Pass), sodass Tonwert- und Kurvenänderungen sofort sichtbar sind!

### 2.2 Editor-Store & Aktionsketten-Logik (`editor.store.ts`, `A52`, `E29`)

1. **Zustand (Signals, `providedIn: 'root'`):**
   - `active`: `boolean` (Editor-Modus an/aus in der Großansicht, Taste `E`).
   - `photoId`: folgt `ViewerStore.photo()?.id`. Lädt beim Wechsel `SidecarApi.getSidecar(scanId, photoId)`.
   - `ops`: `EditOp[]` (vollständige Kette inkl. etwaiger unbekannter Ops, die unantastbar bleiben!).
   - `selectedOpId`: aktuell hervorgehobene Aktion in der Kette.
   - `compareMode`: `'off' | 'original' | 'split'` (`\` / `Shift+V` bzw. `Shift+\`), `splitPos: number` (`0.1..0.9`, Default `0.5`).
   - `cropMode`: `boolean` (`C` im Editor).
   - `dirty` / `saving` / `saveError` Status.
2. **Aktionsketten-Operationen (reine Logik in `action-chain.logic.ts` mit eigenen Specs):**
   - `upsertFromSlider(ops, opType, params)`:
     - Aktualisiert die **zuletzt passende, aktive** Op dieses Typs, falls keine andere nicht-kommutative Op (z. B. `crop`, `monochrome`, `curves`) dahinter liegt – oder aktualisiert die gezielt selektierte Op (`selectedOpId`), wenn sie denselben Typ hat.
     - Legt sonst sauber eine neue Op am Ende mit neuer Kurz-ID (`op_<base36>`) an.
     - Wird ein Regler auf seinen Neutralwert (`0`) zurückgezogen, wird die Op entfernt (keine nutzlosen Null-Ops im JSON!).
   - `addOp(ops, opType, params)`: fügt explizit einen neuen Schritt am Ende an (z. B. eine zweite Kurve).
   - `removeOp(ops, id)`: **löscht eine beliebige Op an jeder Position (Anfang, Mitte, Ende)**, ohne andere Ops zu beschädigen!
   - `toggleOp(ops, id)`: schaltet `enabled` um (`true`/`false`).
   - `moveOp(ops, id, toIndex)`: verschiebt eine Op innerhalb der Kette (per Drag & Drop oder ↑/↓-Knöpfe für Tastaturbedienung).
   - `resetAll()`: leert alle bekannten Ops (behält unbekannte Forward-Compat-Ops oder fragt explizit).
3. **Undo/Redo (`Mod+Z` / `Mod+Shift+Z`):**
   - Pro Foto-Session ein Undo/Redo-Stack (max. 100 Snapshots der `ops`-Liste).
   - Kontinuierliches Ziehen eines Reglers wird zu **einem** Undo-Schritt zusammengefasst (`beginGesture()` / `commitGesture()`).
   - Auch das Löschen einer Aktion mittendrin ist sofort mit `Mod+Z` rückgängig machbar!
4. **Automatisches Speichern (entprellt, `A51`):**
   - Nach jeder Änderung (300 ms Debounce nach Loslassen, sofort beim Foto-Wechsel oder Schließen des Editors) ruft `EditorStore` `SidecarApi.saveSidecar` auf.
   - Aktualisiert `editHash` und `opCount` in `PhotosStore`, sodass Raster-Thumbnail und Filmstreifen-Vorschau beim Zurückwechseln sofort die entwickelte Version zeigen!
   - Im Read-Only-Modus (`!capabilities.writable`): Editor zeigt bestehende Aktionskette und Vorher/Nachher schreibgeschützt an, mit klarem Hinweis („Nur-Lese-Modus“).

### 2.3 Editor-UI-Komponenten (`E28`, `E30`, `E31`)

1. **Dock-Integration im rechten Panel (`app.html`, `layout.store.ts`, `inspector.*`):**
   - Im geöffneten Viewer bietet das rechte Dock-Panel kompakte Tabs: **`Info` | `Bearbeiten` | `Aktionen`** (mit Zähler-Badge an `Aktionen`, z. B. `Aktionen (5)`).
   - Taste `E` in der Großansicht öffnet das Panel direkt im Tab `Bearbeiten` (bzw. schließt es wieder).
   - Schmale Fenster (< 900 px) bleiben wie beim Inspector überlagernd und mit `Esc` schließbar.
2. **Tab `Bearbeiten` (`editor-panel.*`):**
   - Oben: Live-RGB-Histogramm + Vorher/Nachher-Toggle + „Zurücksetzen“-Knopf.
   - Klar gegliederte, aufklappbare Abschnitte (schlank, Lightroom-vertraut):
     - **Licht**: Belichtung (`-5..+5 EV`), Helligkeit, Kontrast, Lichter, Tiefen, Weiß, Schwarz (jeder Regler mit Doppelklick auf Label/Regler = Zurücksetzen auf 0 + numerischer Wert in `tabular-nums`).
     - **Farbe**: Temperatur, Tönung, Dynamik, Sättigung, Schwarzweiß-Toggle + R/G/B-Mixer (sichtbar wenn S/W aktiv).
     - **Farbkurven (`curves-editor.*`)**: Interaktives SVG/Canvas-Kurven-Widget mit Kanal-Wahl (`RGB` / `R` / `G` / `B`), Klick auf Kurve fügt Punkt hinzu, Ziehen bewegt Punkt (streng monoton geclampt), Doppelklick / `Backspace` / Rechtsklick entfernt Punkt, Kurven-Histogramm im Hintergrund!
     - **Geometrie**: Knöpfe 90° links/rechts (`rotate`), Spiegeln H/V (`flip`), Knopf „Zuschnitt & Begradigen (`C`)“.
     - **Details**: Schärfen (Stärke `0..100`, Radius `0.5..3.0`).
3. **Tab `Aktionen` (`action-chain.*`):**
   - Listet alle Einträge in `ops` in exakter Ausführungsreihenfolge (1…N) mit:
     - Menschenlesbarem Namen & Parameter-Kurzfassung (z. B. `Belichtung  +0,45 EV`, `Kontrast  +18`, `Kurven  RGB (4 Pkt.)`, `Zuschnitt  16:9 · -1,2°`).
     - **Aktiv/Inaktiv-Schalter** (Auge-Icon / Checkbox, Tastatur-fokussierbar).
     - **Reihenfolge ändern** (↑ / ↓ Knöpfe + Drag-Handle).
     - **Löschen-Knopf** (entfernt gezielt genau diese Aktion mittendrin!).
     - Klick auf einen Eintrag wählt ihn aus und springt/fokussiert seine Parameter.
     - Unbekannte Ops aus neueren Versionen werden mit neutralem Hinweis „Unbekannte Aktion (beibehalten)“ angezeigt.
     - Unten: Knopf „+ Schritt hinzufügen“ (z. B. zweite Kurve) und „Alle Bearbeitungen zurücksetzen“.
4. **Bühnen-Integration (`viewer-stage.*`, `crop-overlay.*`, `E30`, `E31`):**
   - Im Editor-Modus rendert die Bühne über den Live-Canvas (nahtlos mit bestehendem Zoom & Pan aus `ViewerStore`!).
   - **Vorher/Nachher (`\` / `Shift+V`):** Blendet sofort das unbearbeitete Bild ein (`Original`-Badge); im Split-Modus (`Shift+\`) liegt ein ziehbarer vertikaler Trenner über der Bühne.
   - **Zuschnitt-Overlay (`crop-overlay.*`, Taste `C`):**
     - Zeigt das vollständige gedrehte Bild abgedunkelt hinter dem hellen Zuschnitt-Rahmen, 8 Zieh-Griffe (Ecken + Kanten), Drittel-Regel-Gitter, kompakte Leiste für Seitenverhältnis (`Frei`, `Original`, `1:1`, `3:2`, `4:3`, `16:9`, `5:4`), Begradigen-Regler (`-45°..+45°`), `Übernehmen (Enter)` und `Abbrechen (Esc)`.
     - Bei aktivem Zuschnitt wird `Esc` in `esc-step.ts` vor Zoom/Viewer abgefangen!
5. **Tastatur & i18n:**
   - Neue Aktionen im `action-catalog.ts` + `action-catalog.de.ts` + `keymap.base.json`:
     - `editor.toggle` (`e`), `editor.crop` (`c`), `editor.compare` (`\`, `Shift+v`), `editor.compareSplit` (`Shift+\`), `editor.undo` (`Mod+z`), `editor.redo` (`Mod+Shift+z`, `Mod+y`), `editor.reset` (Palette/Menü).
   - **Wichtig:** Im Viewer war `viewer.rotateLeft` (`[` / `Shift+l`) bisher nur eine flüchtige Ansichts-Drehung – klar trennen oder im Editor als echte persistente `rotate`-Op anlegen (im Viewer ohne Editor-Modus bleibt schnelle Vorschau-Drehung oder persistente Drehung per Kontextmenü; im Design sauber dokumentieren und testen!).
   - Alle Texte vollständig in EN + DE, alle Farben als Tokens in `src/styles.css` (beide Themes, WCAG AA).

---

## 3. Pflicht-Tests & Akzeptanzkriterien

1. **Frontend (`pnpm test`, `pnpm lint`, `pnpm format:check`, `pnpm build`):**
   - `edit-math.spec.ts`: **alle Vektoren aus `tests/edit-vectors.json` bestehen mit Toleranz ≤ 1/255**!
   - `action-chain.logic.spec.ts`: Hinzufügen, Regler-Update, Neutralwert-Entfernung, **Löschen am Anfang / in der Mitte / am Ende**, Deaktivieren, Umsortieren, Erhalt unbekannter Ops, Undo/Redo.
   - `editor.store.spec.ts`: Laden/Speichern mit `FakeSidecarApi`, Debounce, Flush bei Foto-Wechsel, Read-Only-Modus, Aktualisierung des `editHash` im `PhotosStore`.
   - `curves-editor.spec.ts` (Monotonie, Punkt hinzufügen/entfernen, Grenzpunkte) & `crop-overlay.spec.ts` (Seitenverhältnis-Lock, Clamping `[0..1]`, `Esc` bricht ab).
   - `esc-step.spec.ts`, `keymap.spec.ts`, Kontrast-Spec, i18n-Vollständigkeit.
2. **Manuelle Smoke-Prüfung (Desktop & Browser):**
   - 61-MP-ARW öffnen, `E` drücken, Belichtung/Kontrast/Kurve/Zuschnitt anpassen → flüssige Live-Vorschau, Histogramm reagiert, `\` zeigt Vorher/Nachher, Kontrast-Schritt mitten in der Aktionskette löschen → Bild aktualisiert sofort, JSON auf Platte ist plausibel und menschenlesbar, Zurück ins Raster → Kachel zeigt entwickelte Vorschau!
3. **Abschluss-Gate:** `pnpm check` grün; Conventional Commit (z. B. `feat(editor): WebGL2 live preview, curves, crop overlay and action chain UI`). Kein `git push`.
