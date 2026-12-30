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
  /** Context menu. */
  show: 'Show large',
  showPhotos: 'Show photos',
  withSubfolders: 'With subfolders',
  readAgain: 'Read again',
  paletteTitle: 'Command palette',
  palettePlaceholder: 'Type a command…',
  paletteEmpty: 'No command matches.',
  /** The App, Edit and Window menus of macOS, in the words of the system. */
  system: {
    about: 'About Photo Commander',
    settings: 'Settings…',
    exportSettings: 'Export Settings…',
    importSettings: 'Import Settings…',
    services: 'Services',
    hide: 'Hide Photo Commander',
    hideOthers: 'Hide Others',
    showAll: 'Show All',
    quit: 'Quit Photo Commander',
    edit: 'Edit',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    selectAll: 'Select All',
    window: 'Window',
    minimize: 'Minimize',
    maximize: 'Zoom',
    closeWindow: 'Close Window',
  },
};

export type MenusTextsEn = typeof EN;
export const MENUS_TEXTS = translatable('menus', EN, { de: MENUS_TEXTS_DE });
