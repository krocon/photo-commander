import { bytes, num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import type { SettingScope } from '../../core/settings/settings.models';
import type { Section, ShownKey } from './settings-rows';
import { SETTINGS_TEXTS_DE } from './settings-texts.de';

const EN = {
  title: 'Settings',
  close: 'Close',
  sections: {
    general: 'General',
    library: 'Folders',
    grid: 'Grid',
    viewer: 'Large view',
    cache: 'Cache',
  } satisfies Record<Section, string>,
  labels: {
    'general.language': 'Language',
    'appearance.theme': 'Colour scheme',
    'library.recursive': 'Include subfolders',
    'grid.tileWidth': 'Tile size',
    'grid.fit': 'Photos in tiles',
    'grid.names': 'File names below the photos',
    'grid.badges': 'Mark formats other than JPEG',
    'grid.folders': 'Show subfolders as tiles',
    'viewer.filmstrip': 'Filmstrip',
    'viewer.pinToolbar': 'Always show the toolbar',
    'viewer.space': 'Space bar',
    'viewer.interval': 'Slide show: time per photo',
    'cache.thumbsGiB': 'Thumbnails, at most (GB)',
    'cache.previewsGiB': 'Previews, at most (GB)',
  } satisfies Record<ShownKey, string>,
  hints: {
    'appearance.theme': 'The large view is always dark.',
    'library.recursive':
      'Shows the photos of all folders below, too. Same as the switch above the grid.',
    'grid.folders': 'Not while subfolders are included.',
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
  // your photos
  readOnlyTitle: 'Your photos',
  readOnly:
    'Photo Commander never writes into your photo folders. Settings, thumbnails and previews are in the folder of the app.',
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
