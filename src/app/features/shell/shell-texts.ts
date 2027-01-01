import { num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import { SHELL_TEXTS_DE } from './shell-texts.de';

const EN = {
  copied: 'Path copied.',
  notCopied: 'The path could not be copied.',
  restarted: 'The server was started again.',
  reload: 'Load page again',

  toolbar: 'Toolbar',
  path: 'Folder path',
  /** The folders between the first and the last two of a long path. */
  between: 'Folders in between',
  search: 'Search',
  clearSearch: 'Clear search text',
  format: (name: string) => `Format: ${name}`,
  formats: { all: 'All', jpeg: 'JPEG', raw: 'RAW', other: 'Other' },
  sort: (by: string) => `Sort: ${by}`,
  sorts: {
    name: 'Name',
    taken: 'Date taken',
    modified: 'Date modified',
    size: 'File size',
    rating: 'Rating',
  },
  view: 'View',
  edit: 'Edit',
  more: 'More',
  /** `key` is empty when somebody took the shortcut away. */
  panelsHidden: (key: string) =>
    `Bars hidden. ${key ? `${key} or the` : 'The'} context menu brings them back.`,

  sidebar: 'Folders',
  recent: 'Start folders used before',
  sidebarWidth: 'Width of the folder sidebar',

  status: 'Status',
  dimensions: (width: number, height: number) => `${width} × ${height}`,
  tiles: 'Layout of the photos',
  fit: 'Fit',
  fill: 'Fill',
  justified: 'Justified',
  tileSize: 'Tile size',
  px: (n: number) => `${n} px`,
  folderRead: (name: string, photos: string) => `${name}: ${photos}`,
  position: (at: number, of: number) => `[${num(at)}/${num(of)}]`,
  selected: (count: number, total: number) => `${num(count)} of ${num(total)} selected`,
  clearSelection: 'Clear selection',
  analyzeEyesProgress: (done: number, total: number) =>
    `Checking eyes ${num(done)}/${num(total)} …`,
  cancelEyeAnalysis: 'Cancel eye check',
  eyesAnalyzed: (count: number) =>
    count === 1 ? '1 photo analyzed.' : `${num(count)} photos analyzed.`,
  openEyesFilter: 'Open eyes',
  openEyesFilterLabel: 'Hide photos with closed eyes',
  sharpestFilter: 'Sharpest',
  sharpestFilterLabel: 'Sort by eye sharpness',
  compareNeedTwo: 'Select at least 2 photos to compare.',
  compareCapped: (max: number) => `Comparing the first ${num(max)} selected photos.`,
  proofingFavoritesFilter: (count: number) => `Client favorites (${num(count)})`,
  proofingFavoritesFilterLabel: 'Show only photos marked as favorite by clients',
} as const;

export type ShellTextsEn = typeof EN;
export const SHELL_TEXTS = translatable('shell', EN, { de: SHELL_TEXTS_DE });
