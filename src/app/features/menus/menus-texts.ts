import { translatable } from '../../core/i18n/i18n';
import { MENUS_TEXTS_DE } from './menus-texts.de';

/** Menus and command palette; the items themselves are named in the action catalog. */
const EN = {
  menuBar: 'Menu',
  file: 'File',
  view: 'View',
  photos: 'Photos',
  go: 'Go',
  help: 'Help',
  fillTiles: 'Fill tiles',
  paletteTitle: 'Command palette',
  palettePlaceholder: 'Type a command…',
  paletteEmpty: 'No command matches.',
};

export type MenusTextsEn = typeof EN;
export const MENUS_TEXTS = translatable('menus', EN, { de: MENUS_TEXTS_DE });
