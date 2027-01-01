import { bytes, num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import type { SettingScope } from '../../core/settings/settings.models';
import type { Section, ShownKey } from './settings-rows';
import type { ImportProblem } from './settings-transfer';
import { SETTINGS_TEXTS_DE } from './settings-texts.de';

function amount(settings: number, shortcuts: number): string {
  const s = settings === 1 ? '1 setting' : `${num(settings)} settings`;
  if (!shortcuts) return s;
  return `${s}, ${shortcuts === 1 ? '1 shortcut' : `${num(shortcuts)} shortcuts`}`;
}

const EN = {
  title: 'Settings',
  close: 'Close',
  searchLabel: 'Search settings',
  searchPlaceholder: 'Search settings…',
  clearSearch: 'Clear search',
  categories: 'Settings categories',
  dataCategory: 'Data & backup',
  changedMark: 'Has custom values',
  noResults: (query: string) => `No settings match “${query}”.`,
  searchResults: (count: number) =>
    count === 1 ? '1 matching setting' : `${num(count)} matching settings`,
  sections: {
    general: 'General',
    library: 'Folders',
    grid: 'Grid',
    tagging: 'Tagging',
    viewer: 'Large view',
    export: 'Export',
    cache: 'Cache',
  } satisfies Record<Section, string>,
  labels: {
    'general.language': 'Language',
    'appearance.theme': 'Colour scheme',
    'library.recursive': 'Include subfolders',
    'grid.tileWidth': 'Tile size',
    'grid.justified': 'Justified rows instead of even tiles',
    'grid.fit': 'Photos in tiles',
    'grid.names': 'File names below the photos',
    'grid.badges': 'Mark formats other than JPEG',
    'grid.tagBadges': 'Show ratings, colours and rejected mark',
    'grid.stackVariants': 'Stack variants on their original',
    'grid.folders': 'Show subfolders as tiles',
    'tagging.autoAdvance': 'Move to next photo after tagging',
    'viewer.filmstrip': 'Filmstrip',
    'viewer.pinToolbar': 'Always show the toolbar',
    'viewer.space': 'Space bar',
    'viewer.interval': 'Slide show: time per photo',
    'editor.defaultExportFormat': 'Default format',
    'editor.defaultExportQuality': 'Default quality (JPEG / WebP)',
    'editor.defaultExportSubfolder': 'Default subfolder',
    'cache.thumbsGiB': 'Thumbnails, at most (GB)',
    'cache.previewsGiB': 'Previews, at most (GB)',
  } satisfies Record<ShownKey, string>,
  hints: {
    'appearance.theme': 'The large view is always dark.',
    'library.recursive':
      'Shows the photos of all folders below, too. Same as the switch above the grid.',
    'grid.justified':
      'Every photo in its own shape, all of a row equally high. The sizes are read from the files once.',
    'grid.fit': 'Only for even tiles.',
    'grid.stackVariants': 'Collapse multiple developments of a photo into one tile with a counter.',
    'grid.folders': 'Not while subfolders are included.',
    'tagging.autoAdvance': 'With Shift it always moves on, even when this is off.',
    'editor.defaultExportSubfolder': 'Created inside the photo folder when exporting there.',
    'cache.thumbsGiB': 'The oldest go first when the limit is reached.',
    'cache.previewsGiB': 'Scaled photos for the large view.',
  } satisfies Partial<Record<ShownKey, string>>,
  options: {
    // the languages themselves go by their own names (`languages.ts`)
    'general.language': { system: 'Like the system' },
    'appearance.theme': { dark: 'Dark', light: 'Light', system: 'Like the system' },
    'grid.fit': { contain: 'Fit: the whole photo', cover: 'Fill: the photo is cropped' },
    'viewer.space': { slideshow: 'Starts and stops the slide show', next: 'Next photo' },
    'viewer.interval': { 3: '3 seconds', 5: '5 seconds', 10: '10 seconds' },
    'editor.defaultExportFormat': { jpeg: 'JPEG', png: 'PNG', webp: 'WebP', tiff: 'TIFF' },
  } satisfies Partial<Record<ShownKey, Record<string, string>>>,
  pixels: (n: number) => `${num(n)} px`,
  range: (min: number, max: number) => `${num(min)} to ${num(max)}`,
  /** Only in a browser: there it makes a difference. */
  scopes: {
    device: 'Kept in this browser only.',
    app: 'Kept on the server, for all browsers.',
  } satisfies Record<SettingScope, string>,
  reset: 'Reset',
  resetSection: (section: string) => `Reset “${section}”`,
  resetDone: (section: string) => `“${section}” is back to the defaults.`,
  // cache
  usage: {
    thumbs: (files: number, size: number) => `Thumbnails: ${num(files)} files, ${bytes(size)}`,
    previews: (files: number, size: number) => `Previews: ${num(files)} files, ${bytes(size)}`,
  },
  measuring: 'Measuring…',
  usageFailed: 'The size of the cache could not be determined.',
  clear: { thumbs: 'Clear thumbnails', previews: 'Clear previews' },
  clearQuestion: {
    thumbs: 'Delete all thumbnails? They are made again when you open a folder.',
    previews: 'Delete all previews? They are made again when you open a photo.',
  },
  clearYes: 'Delete',
  clearNo: 'Cancel',
  cleared: 'The cache was cleared.',
  clearFailed: 'The cache could not be cleared.',
  // export and import (A43)
  transfer: {
    title: 'Export and import',
    intro:
      'Language, colours, view and your own shortcuts as one file, for another computer or another browser. Folders and the limits of the cache are not part of it.',
    exported: (file: string) => `Settings exported: ${file}`,
    exportFailed: 'The settings were not exported.',
    /** The general texts of these errors speak of reading. */
    writeErrors: {
      io: 'The disk may be full or write-protected.',
      permission_denied: 'The app has no permission to write there.',
    },
    importTitle: 'Import settings',
    importIntro:
      'Choose a file you exported with Photo Commander. Before anything changes you see what is in it.',
    choose: 'Choose file…',
    problems: {
      too_large: 'This file is too large for a settings file.',
      foreign: 'This is not a settings file of Photo Commander.',
      newer: 'This file comes from a newer version of Photo Commander.',
      unreadable: 'The file could not be read.',
      nothing: 'There is nothing in this file that this version can use.',
    } satisfies Record<ImportProblem, string>,
    unchanged: 'Nothing was changed.',
    question: (file: string) => `Replace your settings with those in “${file}”?`,
    taken: (settings: number, shortcuts: number) =>
      `To be imported: ${amount(settings, shortcuts)}`,
    replacesShortcuts: 'Your own shortcuts are replaced as well.',
    shortcutsStay:
      'The shortcuts stay as they are. They belong to the server, in the file keymap.json in its config folder.',
    skipped: (n: number) =>
      n === 1
        ? 'Skipped: 1 entry that cannot be used here'
        : `Skipped: ${num(n)} entries that cannot be used here`,
    rest: 'Settings the file does not name stay as they are.',
    importYes: 'Import',
    cancel: 'Cancel',
    shortcutsFailed: 'The shortcuts could not be saved.',
    imported: (settings: number, shortcuts: number, skipped: number) =>
      `Imported: ${amount(settings, shortcuts)}.${skipped ? ` Skipped: ${num(skipped)}.` : ''}`,
  },
  // your photos
  readOnlyTitle: 'Your photos',
  readOnly:
    'Photo Commander never changes or deletes your original photos. Ratings and colour labels are stored in small JSON sidecar files; settings, thumbnails and previews are in the folder of the app.',
  // problems
  problems: {
    broken: (file: string) =>
      `The settings file was damaged. The defaults are in use${file ? `; the old file is kept as ${file}` : ''}.`,
    unreadable:
      'The settings file could not be read. It is left as it is, and changes are not written to it.',
    newer_version:
      'The settings file comes from a newer version of the app. It is left as it is, and changes are not written to it.',
    invalid_value: (setting: string) =>
      `A value in the settings file was not valid. The default is in use for: ${setting}`,
    unknown_dropped: 'A setting this version does not know was dropped.',
    other: 'There was a problem with the settings file.',
  },
  saveFailed: 'The settings could not be saved.',
  /** The general texts of these errors speak of reading. */
  writeErrors: {
    io: 'The disk may be full or write-protected.',
    permission_denied: 'The app has no permission to write into its own folder.',
  },
  dismiss: 'OK',
};

export type SettingsTextsEn = typeof EN;
export const SETTINGS_TEXTS = translatable('settings', EN, { de: SETTINGS_TEXTS_DE });
