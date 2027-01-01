import type { ActionGroup } from '../../core/actions/action-catalog';
import { num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import { HELP_TEXTS_DE } from './help-texts.de';

/** List of shortcuts and About. */
const EN = {
  close: 'Close',
  // shortcuts
  shortcutsTitle: 'Keyboard shortcuts',
  search: 'Search shortcuts',
  searchPlaceholder: 'Action or key…',
  noHits: 'No shortcut matches.',
  hits: (n: number) => (n === 1 ? '1 action' : `${num(n)} actions`),
  groups: {
    folders: 'Folders',
    view: 'View',
    photos: 'Photos',
    tagging: 'Tagging',
    photo: 'Selected photo',
    tree: 'Folder tree',
    viewer: 'Large view',
    editor: 'Editor',
    app: 'App',
  } satisfies Record<ActionGroup, string>,
  noShortcut: 'none',
  digits:
    '0–5 rate the photo, 6–9 toggle colour labels, X marks as rejected. Hold Shift to move to the next photo right away.',
  own: 'Set your own shortcuts',
  ownText:
    'Create the file keymap.json in the config folder of the app, next to settings.json. It lists the shortcuts of an action by its id; an empty list removes them. The ids are now shown in the list. “Mod” is ⌘ on macOS and Ctrl on Windows and Linux. The file is read when the app starts.',
  // about
  aboutTitle: 'About Photo Commander',
  appName: 'Photo Commander',
  aboutText: 'Looks at your photos and never changes them.',
  version: 'Version',
  platform: 'Platform',
  license: 'License',
  licenseText: 'MIT · © 2026 Marc Kronberg',
  components: 'Built with',
  componentsText:
    'GuiExpert Table for the grid and the image decoders of craft-libs, among others.',
  notices: 'All components and their licenses are listed in THIRD-PARTY-NOTICES.txt.',
  source: 'Source code',
};

export type HelpTextsEn = typeof EN;
export const HELP_TEXTS = translatable('help', EN, { de: HELP_TEXTS_DE });
