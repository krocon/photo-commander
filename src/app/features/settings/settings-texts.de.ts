import { bytes, num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { SettingsTextsEn } from './settings-texts';

function amount(settings: number, shortcuts: number): string {
  const s = settings === 1 ? '1 Einstellung' : `${num(settings)} Einstellungen`;
  return shortcuts ? `${s}, ${num(shortcuts)} Kürzel` : s;
}

export const SETTINGS_TEXTS_DE: Translation<SettingsTextsEn> = {
  title: 'Einstellungen',
  close: 'Schließen',
  searchLabel: 'Einstellungen durchsuchen',
  searchPlaceholder: 'Einstellungen durchsuchen …',
  clearSearch: 'Suche löschen',
  categories: 'Einstellungskategorien',
  dataCategory: 'Daten & Sicherung',
  changedMark: 'Geänderte Werte',
  noResults: (query) => `Keine Einstellungen für „${query}“ gefunden.`,
  searchResults: (count) =>
    count === 1 ? '1 passende Einstellung' : `${num(count)} passende Einstellungen`,
  sections: {
    general: 'Allgemein',
    library: 'Ordner',
    grid: 'Raster',
    tagging: 'Bewertung',
    viewer: 'Großansicht',
    export: 'Export',
    cache: 'Cache',
  },
  labels: {
    'general.language': 'Sprache',
    'appearance.theme': 'Farbschema',
    'library.recursive': 'Unterordner einschließen',
    'grid.tileWidth': 'Kachelgröße',
    'grid.justified': 'Blocksatz statt gleicher Kacheln',
    'grid.fit': 'Fotos in den Kacheln',
    'grid.names': 'Dateinamen unter den Fotos',
    'grid.badges': 'Andere Formate als JPEG kennzeichnen',
    'grid.tagBadges': 'Sterne, Farben und Ablehnen-Markierung zeigen',
    'grid.stackVariants': 'Varianten auf dem Original stapeln',
    'grid.folders': 'Unterordner als Kacheln zeigen',
    'tagging.autoAdvance': 'Nach dem Bewerten zum nächsten Foto springen',
    'viewer.filmstrip': 'Filmstreifen',
    'viewer.pinToolbar': 'Leiste immer zeigen',
    'viewer.space': 'Leertaste',
    'viewer.interval': 'Diashow: Zeit je Foto',
    'editor.defaultExportFormat': 'Standardformat',
    'editor.defaultExportQuality': 'Standardqualität (JPEG / WebP)',
    'editor.defaultExportSubfolder': 'Standard-Unterordner',
    'cache.thumbsGiB': 'Thumbnails, höchstens (GB)',
    'cache.previewsGiB': 'Vorschauen, höchstens (GB)',
  },
  hints: {
    'appearance.theme': 'Die Großansicht ist immer dunkel.',
    'library.recursive':
      'Zeigt auch die Fotos aller Ordner darunter. Dasselbe wie der Schalter über dem Raster.',
    'grid.justified':
      'Jedes Foto im eigenen Format, alle einer Zeile gleich hoch. Die Maße werden einmal aus den Dateien gelesen.',
    'grid.fit': 'Nur bei gleichen Kacheln.',
    'grid.stackVariants':
      'Fasst mehrere Entwicklungen eines Fotos zu einer Stapel-Kachel mit Zähler zusammen.',
    'grid.folders': 'Nicht, solange Unterordner eingeschlossen sind.',
    'tagging.autoAdvance': 'Mit Umschalt springt es auch dann weiter, wenn dies aus ist.',
    'editor.defaultExportSubfolder': 'Wird beim Export im Foto-Ordner angelegt.',
    'cache.thumbsGiB': 'Ist die Grenze erreicht, fallen die ältesten weg.',
    'cache.previewsGiB': 'Verkleinerte Fotos für die Großansicht.',
  },
  options: {
    'general.language': { system: 'Wie das System' },
    'appearance.theme': { dark: 'Dunkel', light: 'Hell', system: 'Wie das System' },
    'grid.fit': {
      contain: 'Einpassen: das ganze Foto',
      cover: 'Ausfüllen: das Foto wird beschnitten',
    },
    'viewer.space': { slideshow: 'Startet und stoppt die Diashow', next: 'Nächstes Foto' },
    'viewer.interval': { 3: '3 Sekunden', 5: '5 Sekunden', 10: '10 Sekunden' },
    'editor.defaultExportFormat': { jpeg: 'JPEG', png: 'PNG', webp: 'WebP', tiff: 'TIFF' },
  },
  pixels: (n) => `${num(n)} px`,
  range: (min, max) => `${num(min)} bis ${num(max)}`,
  scopes: {
    device: 'Gilt nur in diesem Browser.',
    app: 'Liegt auf dem Server und gilt für alle Browser.',
  },
  reset: 'Zurücksetzen',
  resetSection: (section) => `„${section}“ zurücksetzen`,
  resetDone: (section) => `„${section}“ steht wieder auf den Vorgaben.`,
  usage: {
    thumbs: (files, size) => `Thumbnails: ${num(files)} Dateien, ${bytes(size)}`,
    previews: (files, size) => `Vorschauen: ${num(files)} Dateien, ${bytes(size)}`,
  },
  measuring: 'Wird gemessen …',
  usageFailed: 'Die Größe des Caches ließ sich nicht ermitteln.',
  clear: { thumbs: 'Thumbnails löschen', previews: 'Vorschauen löschen' },
  clearQuestion: {
    thumbs: 'Alle Thumbnails löschen? Sie entstehen neu, wenn du einen Ordner öffnest.',
    previews: 'Alle Vorschauen löschen? Sie entstehen neu, wenn du ein Foto öffnest.',
  },
  clearYes: 'Löschen',
  clearNo: 'Abbrechen',
  cleared: 'Der Cache ist geleert.',
  clearFailed: 'Der Cache ließ sich nicht leeren.',
  transfer: {
    title: 'Export und Import',
    intro:
      'Sprache, Farben, Ansicht und deine eigenen Kürzel als eine Datei, für einen anderen Rechner oder Browser. Ordner und die Grenzen des Caches gehören nicht dazu.',
    exported: (file) => `Einstellungen exportiert: ${file}`,
    exportFailed: 'Die Einstellungen wurden nicht exportiert.',
    writeErrors: {
      io: 'Vielleicht ist der Datenträger voll oder schreibgeschützt.',
      permission_denied: 'Die App darf dort nicht schreiben.',
    },
    importTitle: 'Einstellungen importieren',
    importIntro:
      'Wähle eine Datei, die du mit Photo Commander exportiert hast. Bevor sich etwas ändert, siehst du, was darin steht.',
    choose: 'Datei wählen …',
    problems: {
      too_large: 'Diese Datei ist zu groß für eine Einstellungsdatei.',
      foreign: 'Das ist keine Einstellungsdatei von Photo Commander.',
      newer: 'Diese Datei stammt von einer neueren Version von Photo Commander.',
      unreadable: 'Die Datei ließ sich nicht lesen.',
      nothing: 'In dieser Datei steht nichts, was diese Version verwenden kann.',
    },
    unchanged: 'Es wurde nichts geändert.',
    question: (file) => `Deine Einstellungen durch die aus „${file}“ ersetzen?`,
    taken: (settings, shortcuts) => `Importiert werden: ${amount(settings, shortcuts)}`,
    replacesShortcuts: 'Auch deine eigenen Kürzel werden ersetzt.',
    shortcutsStay:
      'Die Kürzel bleiben, wie sie sind. Sie gehören dem Server und stehen in der Datei keymap.json in seinem Konfigurationsordner.',
    skipped: (n) =>
      n === 1
        ? 'Übersprungen: 1 Eintrag, der hier nicht zu verwenden ist'
        : `Übersprungen: ${num(n)} Einträge, die hier nicht zu verwenden sind`,
    rest: 'Einstellungen, die nicht in der Datei stehen, bleiben, wie sie sind.',
    importYes: 'Importieren',
    cancel: 'Abbrechen',
    shortcutsFailed: 'Die Kürzel ließen sich nicht speichern.',
    imported: (settings, shortcuts, skipped) =>
      `Importiert: ${amount(settings, shortcuts)}.${skipped ? ` Übersprungen: ${num(skipped)}.` : ''}`,
  },
  readOnlyTitle: 'Deine Fotos',
  readOnly:
    'Photo Commander ändert oder löscht deine Originalfotos nie. Bewertungen und Farblabels stehen in kleinen JSON-Seitendateien; Einstellungen, Thumbnails und Vorschauen liegen im Ordner der App.',
  problems: {
    broken: (file) =>
      `Die Einstellungsdatei war beschädigt. Es gelten die Vorgaben${file ? `; die alte Datei liegt noch als ${file} da` : ''}.`,
    unreadable:
      'Die Einstellungsdatei ließ sich nicht lesen. Sie bleibt, wie sie ist; Änderungen werden nicht hineingeschrieben.',
    newer_version:
      'Die Einstellungsdatei stammt von einer neueren Version der App. Sie bleibt, wie sie ist; Änderungen werden nicht hineingeschrieben.',
    invalid_value: (setting) =>
      `Ein Wert in der Einstellungsdatei war ungültig. Die Vorgabe gilt für: ${setting}`,
    unknown_dropped: 'Eine Einstellung, die diese Version nicht kennt, wurde verworfen.',
    other: 'Es gab ein Problem mit der Einstellungsdatei.',
  },
  saveFailed: 'Die Einstellungen ließen sich nicht speichern.',
  writeErrors: {
    io: 'Vielleicht ist der Datenträger voll oder schreibgeschützt.',
    permission_denied: 'Die App darf nicht in ihren eigenen Ordner schreiben.',
  },
  dismiss: 'OK',
};
