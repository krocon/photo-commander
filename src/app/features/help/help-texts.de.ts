import { num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { HelpTextsEn } from './help-texts';

export const HELP_TEXTS_DE: Translation<HelpTextsEn> = {
  close: 'Schließen',
  shortcutsTitle: 'Tastaturkürzel',
  search: 'Kürzel suchen',
  searchPlaceholder: 'Aktion oder Taste …',
  noHits: 'Kein Kürzel passt.',
  hits: (n) => (n === 1 ? '1 Aktion' : `${num(n)} Aktionen`),
  groups: {
    folders: 'Ordner',
    view: 'Ansicht',
    photos: 'Fotos',
    tagging: 'Bewertung',
    photo: 'Ausgewähltes Foto',
    tree: 'Ordnerbaum',
    viewer: 'Großansicht',
    editor: 'Editor',
    app: 'App',
  },
  noShortcut: 'keins',
  digits:
    '0–5 bewerten das Foto, 6–9 schalten Farblabels um, X markiert zum Löschen. Mit Umschalt geht es sofort weiter zum nächsten Foto.',
  own: 'Eigene Kürzel festlegen',
  ownText:
    'Lege im Konfigurationsordner der App neben settings.json die Datei keymap.json an. Darin stehen zur Id einer Aktion ihre Kürzel; eine leere Liste entfernt sie. Die Ids stehen jetzt in der Liste. „Mod“ ist ⌘ auf macOS und Strg unter Windows und Linux. Die Datei wird beim Start der App gelesen.',
  aboutTitle: 'Über Photo Commander',
  appName: 'Photo Commander',
  aboutText: 'Zeigt deine Fotos und ändert sie nie.',
  version: 'Version',
  platform: 'Plattform',
  license: 'Lizenz',
  licenseText: 'MIT · © 2026 Marc Kronberg',
  components: 'Gebaut mit',
  componentsText:
    'Unter anderem GuiExpert Table für das Raster und den Bild-Decodern aus craft-libs.',
  notices: 'Alle Bestandteile und ihre Lizenzen stehen in THIRD-PARTY-NOTICES.txt.',
  source: 'Quellcode',
};
