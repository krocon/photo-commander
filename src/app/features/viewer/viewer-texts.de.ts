import { num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { ViewerTextsEn } from './viewer-texts';

export const VIEWER_TEXTS_DE: Translation<ViewerTextsEn> = {
  region: (name) => `Großansicht: ${name}`,
  toolbar: 'Werkzeuge für das Foto',
  close: 'Schließen',
  filmstrip: 'Filmstreifen',
  count: (at, of) => `[${num(at)}/${num(of)}]`,
  position: (at, of) => `${num(at)} von ${num(of)}`,
  percent: (p) => `${num(p)} %`,
  loading: 'Lädt …',
  failed: 'Dieses Foto lässt sich nicht anzeigen.',
  failedWhy: 'Die Datei ist beschädigt, oder dieses Format lässt sich hier nicht darstellen.',
  gone: 'Dieses Foto ist nicht mehr da.',
  goneWhy: 'Es wurde verschoben oder gelöscht, oder das Laufwerk ist nicht verbunden.',
  smaller: 'Von diesem Foto lässt sich nur eine kleinere Fassung anzeigen.',
  smallerWhy: 'Das vollständige Bild ließ sich nicht laden.',
  slideshowOn: (seconds) => `Diashow gestartet, ${num(seconds)} Sekunden je Foto.`,
  slideshowOff: 'Diashow angehalten.',
  slideshowEnd: 'Die Diashow ist beim letzten Foto angekommen.',
};
