import { num1 } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import { INSPECTOR_TEXTS_DE } from './inspector-texts.de';

const EN = {
  region: 'Photo info',
  close: 'Close photo info',
  inspectorWidth: 'Width of the right panel',
  px: (n: number) => `${n} px`,
  nothing: 'Go to a photo to see its details here.',
  histogram: 'RGB histogram',
  histogramTitle: 'Histogram',
  histogramToggle: 'Show or hide histogram',
  noHistogram: 'No histogram for this photo.',

  name: 'File name',
  location: 'Location',
  size: 'Size',
  dimensions: 'Dimensions',
  preview: 'Embedded preview',
  taken: 'Date taken',
  modified: 'Date modified',
  camera: 'Camera',
  lens: 'Lens',
  focal: 'Focal length',
  bias: 'Exposure bias',
  whiteBalance: 'White balance',
  flash: 'Flash',
  colorSpace: 'Colour space',

  pixels: (width: number, height: number, megapixels: number) =>
    `${width} × ${height} (${num1(megapixels)} MP)`,
  iso: (n: number) => `ISO ${n}`,
  mm: (n: number) => `${num1(n)} mm`,
  equivalent: (mm: number, full: number) => `${num1(mm)} mm (${num1(full)} mm equivalent)`,
  aperture: (n: number) => `f/${num1(n)}`,
  seconds: (time: string) => `${time} s`,
  ev: (sign: string, n: number) => `${sign}${num1(n)} EV`,
  whiteBalances: { auto: 'Automatic', manual: 'Manual' },
  flashOn: 'Fired',
  flashOff: 'Did not fire',
} as const;

export type InspectorTextsEn = typeof EN;
export const INSPECTOR_TEXTS = translatable('inspector', EN, { de: INSPECTOR_TEXTS_DE });
