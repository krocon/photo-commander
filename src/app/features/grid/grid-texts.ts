import { num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import { GRID_TEXTS_DE } from './grid-texts.de';

const EN = {
  region: 'Photos',
  photo: (name: string, at: number, of: number) => `${name}, ${num(at)} of ${num(of)}`,
  folder: (name: string) => `Folder ${name}`,
  photos: (n: number) => (n === 1 ? '1 photo' : `${num(n)} photos`),
  hits: (n: number, of: number) => `${num(n)} of ${num(of)} photos`,
  scanning: (n: number) => (n > 0 ? `Reading … ${num(n)} photos` : 'Reading …'),
  dates: (done: number, total: number) => `Reading photo data … ${num(done)} of ${num(total)}`,
  empty: 'No photos in this folder.',
  includeSubfolders: 'Include subfolders',
  noHits: 'No photo matches the search.',
  clearFilter: 'Clear search',
  failed: 'This folder cannot be read.',
  keptOld: 'The folder could not be read again. These photos may be out of date.',
  retry: 'Try again',
  truncated: (n: number) =>
    `Only the first ${num(n)} photos are shown. Open a subfolder to see the others.`,
  unreadable: (n: number) =>
    n === 1 ? '1 subfolder could not be read.' : `${num(n)} subfolders could not be read.`,
  welcome: 'Which folder are your photos in?',
  welcomeHint: 'Photo Commander only looks at them. It never changes or moves a file.',
  openFolder: 'Open folder …',
  expandStack: (total: number) => `Expand stack (${num(total)} items)`,
  collapseStack: (total: number) => `Collapse stack (${num(total)} items)`,
  eyeSharp: (score: number) => `Eyes open, sharpness ${num(score)}`,
  eyeSquinting: (score: number) => `Eyes squinting, sharpness ${num(score)}`,
  eyeClosed: (score: number) => `Eyes closed, sharpness ${num(score)}`,
} as const;

export type GridTextsEn = typeof EN;
export const GRID_TEXTS = translatable('grid', EN, { de: GRID_TEXTS_DE });
