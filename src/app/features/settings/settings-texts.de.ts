import { bytes, num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { SettingsTextsEn } from './settings-texts';

export const SETTINGS_TEXTS_DE: Translation<SettingsTextsEn> = {
  title: 'Einstellungen',
  close: 'Schließen',
  sections: {
    general: 'Allgemein',
    library: 'Ordner',
    grid: 'Raster',
    viewer: 'Großansicht',
    cache: 'Cache',
  },
  labels: {
    'general.language': 'Sprache',
    'appearance.theme': 'Farbschema',
    'library.recursive': 'Unterordner einschließen',
    'grid.tileWidth': 'Kachelgröße',
    'grid.fit': 'Fotos in den Kacheln',
    'grid.names': 'Dateinamen unter den Fotos',
    'grid.badges': 'Andere Formate als JPEG kennzeichnen',
    'grid.folders': 'Unterordner als Kacheln zeigen',
    'viewer.filmstrip': 'Filmstreifen',
    'viewer.pinToolbar': 'Leiste immer zeigen',
    'viewer.space': 'Leertaste',
    'viewer.interval': 'Diashow: Zeit je Foto',
    'cache.thumbsGiB': 'Thumbnails, höchstens (GB)',
    'cache.previewsGiB': 'Vorschauen, höchstens (GB)',
  },
  hints: {
    'appearance.theme': 'Die Großansicht ist immer dunkel.',
    'library.recursive':
      'Zeigt auch die Fotos aller Ordner darunter. Dasselbe wie der Schalter über dem Raster.',
    'grid.folders': 'Nicht, solange Unterordner eingeschlossen sind.',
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
  readOnlyTitle: 'Deine Fotos',
  readOnly:
    'Photo Commander schreibt nie in deine Foto-Ordner. Einstellungen, Thumbnails und Vorschauen liegen im Ordner der App.',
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
