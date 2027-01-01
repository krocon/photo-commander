import { num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { GridTextsEn } from './grid-texts';

export const GRID_TEXTS_DE: Translation<GridTextsEn> = {
  region: 'Fotos',
  photo: (name, at, of) => `${name}, ${num(at)} von ${num(of)}`,
  folder: (name) => `Ordner ${name}`,
  photos: (n) => (n === 1 ? '1 Foto' : `${num(n)} Fotos`),
  hits: (n, of) => `${num(n)} von ${num(of)} Fotos`,
  scanning: (n) => (n > 0 ? `Lese … ${num(n)} Fotos` : 'Lese …'),
  dates: (done, total) => `Lese Fotodaten … ${num(done)} von ${num(total)}`,
  empty: 'Keine Fotos in diesem Ordner.',
  includeSubfolders: 'Unterordner einschließen',
  noHits: 'Kein Foto passt zur Suche.',
  clearFilter: 'Suche leeren',
  failed: 'Dieser Ordner lässt sich nicht lesen.',
  keptOld: 'Der Ordner ließ sich nicht neu einlesen. Diese Fotos sind vielleicht veraltet.',
  retry: 'Erneut versuchen',
  truncated: (n) =>
    `Gezeigt werden nur die ersten ${num(n)} Fotos. Die übrigen siehst du in den Unterordnern.`,
  unreadable: (n) =>
    n === 1
      ? '1 Unterordner ließ sich nicht lesen.'
      : `${num(n)} Unterordner ließen sich nicht lesen.`,
  welcome: 'In welchem Ordner liegen deine Fotos?',
  welcomeHint: 'Photo Commander sieht sie nur an. Es ändert und verschiebt keine Datei.',
  openFolder: 'Ordner öffnen …',
  expandStack: (total) => `Stapel aufklappen (${num(total)} Elemente)`,
  collapseStack: (total) => `Stapel zuklappen (${num(total)} Elemente)`,
  eyeSharp: (score) => `Augen offen, Schärfe ${num(score)}`,
  eyeSquinting: (score) => `Blinzelt, Schärfe ${num(score)}`,
  eyeClosed: (score) => `Augen zu, Schärfe ${num(score)}`,
};
