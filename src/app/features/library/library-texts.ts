import { num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import { LIBRARY_TEXTS_DE } from './library-texts.de';

const EN = {
  tree: 'Folders',
  noRoots: 'No folder opened yet.',
  retry: 'Try again',
  noSubfolders: (name: string) => `${name} has no subfolders.`,
  truncated: (n: number) => `Only the first ${num(n)} folders are shown.`,

  pickerTitle: 'Open folder',
  /** The place above the start folders. */
  pickerTop: 'All start folders',
  pickerList: (place: string) => `Folders in ${place}`,
  pickerUp: 'Up one folder',
  pickerReading: 'Reading …',
  pickerEmpty: 'No subfolders in here.',
  open: 'Open',
  openNamed: (name: string) => `Open “${name}”`,
  cancel: 'Cancel',
} as const;

export type LibraryTextsEn = typeof EN;
export const LIBRARY_TEXTS = translatable('library', EN, { de: LIBRARY_TEXTS_DE });
