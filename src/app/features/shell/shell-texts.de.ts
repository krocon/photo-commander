import { num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { ShellTextsEn } from './shell-texts';

export const SHELL_TEXTS_DE: Translation<ShellTextsEn> = {
  copied: 'Pfad kopiert.',
  notCopied: 'Der Pfad ließ sich nicht kopieren.',
  restarted: 'Der Server wurde neu gestartet.',
  reload: 'Seite neu laden',

  toolbar: 'Werkzeugleiste',
  path: 'Ordnerpfad',
  between: 'Ordner dazwischen',
  search: 'Suchen',
  clearSearch: 'Suchtext löschen',
  format: (name) => `Format: ${name}`,
  formats: { all: 'Alle', jpeg: 'JPEG', raw: 'RAW', other: 'Sonstige' },
  sort: (by) => `Sortierung: ${by}`,
  sorts: {
    name: 'Name',
    taken: 'Aufnahmedatum',
    modified: 'Änderungsdatum',
    size: 'Dateigröße',
    rating: 'Bewertung',
  },
  view: 'Ansicht',
  edit: 'Bearbeiten',
  more: 'Mehr',
  panelsHidden: (key) =>
    `Leisten ausgeblendet. ${key ? `${key} oder das` : 'Das'} Kontextmenü holt sie zurück.`,

  sidebar: 'Ordner',
  recent: 'Früher genutzte Startordner',
  sidebarWidth: 'Breite der Ordnerleiste',

  status: 'Status',
  dimensions: (width, height) => `${width} × ${height}`,
  tiles: 'Anordnung der Fotos',
  fit: 'Einpassen',
  fill: 'Ausfüllen',
  justified: 'Blocksatz',
  tileSize: 'Kachelgröße',
  px: (n) => `${n} px`,
  folderRead: (name, photos) => `${name}: ${photos}`,
  position: (at, of) => `[${num(at)}/${num(of)}]`,
  selected: (count, total) => `${num(count)} von ${num(total)} ausgewählt`,
  clearSelection: 'Auswahl aufheben',
  analyzeEyesProgress: (done, total) => `Augen prüfen ${num(done)}/${num(total)} …`,
  cancelEyeAnalysis: 'Augenprüfung abbrechen',
  eyesAnalyzed: (count) => (count === 1 ? '1 Foto analysiert.' : `${num(count)} Fotos analysiert.`),
  openEyesFilter: 'Offene Augen',
  openEyesFilterLabel: 'Fotos mit geschlossenen Augen ausblenden',
  sharpestFilter: 'Schärfste',
  sharpestFilterLabel: 'Nach Augenschärfe sortieren',
  compareNeedTwo: 'Wähle mindestens 2 Fotos zum Vergleichen aus.',
  compareCapped: (max) => `Es werden die ersten ${num(max)} ausgewählten Fotos verglichen.`,
  proofingFavoritesFilter: (count) => `Kunden-Favoriten (${num(count)})`,
  proofingFavoritesFilterLabel: 'Nur von Kunden als Favorit markierte Fotos anzeigen',
};
