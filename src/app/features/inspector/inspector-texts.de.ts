import { num1 } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { InspectorTextsEn } from './inspector-texts';

export const INSPECTOR_TEXTS_DE: Translation<InspectorTextsEn> = {
  region: 'Foto-Info',
  close: 'Foto-Info schließen',
  inspectorWidth: 'Breite des rechten Bereichs',
  px: (n) => `${n} px`,
  nothing: 'Geh auf ein Foto, dann stehen hier seine Angaben.',
  histogram: 'RGB-Histogramm',
  histogramTitle: 'Histogramm',
  histogramToggle: 'Histogramm ein- oder ausblenden',
  noHistogram: 'Kein Histogramm für dieses Foto.',

  name: 'Dateiname',
  location: 'Speicherort',
  size: 'Größe',
  dimensions: 'Maße',
  preview: 'Eingebettete Vorschau',
  taken: 'Aufgenommen',
  modified: 'Geändert',
  camera: 'Kamera',
  lens: 'Objektiv',
  focal: 'Brennweite',
  bias: 'Belichtungskorrektur',
  whiteBalance: 'Weißabgleich',
  flash: 'Blitz',
  colorSpace: 'Farbraum',

  pixels: (width, height, megapixels) => `${width} × ${height} (${num1(megapixels)} MP)`,
  iso: (n) => `ISO ${n}`,
  mm: (n) => `${num1(n)} mm`,
  equivalent: (mm, full) => `${num1(mm)} mm (entspricht ${num1(full)} mm)`,
  aperture: (n) => `f/${num1(n)}`,
  seconds: (time) => `${time} s`,
  ev: (sign, n) => `${sign}${num1(n)} EV`,
  whiteBalances: { auto: 'Automatisch', manual: 'Manuell' },
  flashOn: 'Ausgelöst',
  flashOff: 'Nicht ausgelöst',
};
