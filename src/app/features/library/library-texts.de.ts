import { num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { LibraryTextsEn } from './library-texts';

export const LIBRARY_TEXTS_DE: Translation<LibraryTextsEn> = {
  tree: 'Ordner',
  noRoots: 'Noch kein Ordner geöffnet.',
  retry: 'Erneut versuchen',
  noSubfolders: (name) => `${name} hat keine Unterordner.`,
  truncated: (n) => `Gezeigt werden nur die ersten ${num(n)} Ordner.`,

  pickerTitle: 'Ordner öffnen',
  pickerTop: 'Alle Startordner',
  pickerList: (place) => `Ordner in ${place}`,
  pickerUp: 'Einen Ordner höher',
  pickerReading: 'Lese …',
  pickerEmpty: 'Hier gibt es keine Unterordner.',
  open: 'Öffnen',
  openNamed: (name) => `„${name}“ öffnen`,
  cancel: 'Abbrechen',
};
