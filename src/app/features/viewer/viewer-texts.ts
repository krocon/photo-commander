import { num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import { VIEWER_TEXTS_DE } from './viewer-texts.de';

/** Texts of the large view; the buttons take theirs from the actions. */
const EN = {
  region: (name: string) => `Large view: ${name}`,
  toolbar: 'Photo tools',
  edit: 'Edit',
  close: 'Close',
  filmstrip: 'Filmstrip',
  count: (at: number, of: number) => `[${num(at)}/${num(of)}]`,
  position: (at: number, of: number) => `${num(at)} of ${num(of)}`,
  percent: (p: number) => `${num(p)} %`,
  loading: 'Loading …',
  failed: 'This photo cannot be shown.',
  failedWhy: 'The file is damaged, or this format cannot be displayed here.',
  gone: 'This photo is no longer there.',
  goneWhy: 'It was moved or deleted, or its drive is not connected.',
  smaller: 'Only a smaller version of this photo can be shown.',
  smallerWhy: 'The full image could not be loaded.',
  slideshowOn: (seconds: number) => `Slide show started, ${num(seconds)} seconds per photo.`,
  slideshowOff: 'Slide show stopped.',
  slideshowEnd: 'The slide show has reached the last photo.',
  noFaceDetected: 'No face detected in this photo.',
  eyeFocus: (index: number, total: number) => `Eye focus ${num(index)} of ${num(total)}.`,
  faceFollowOn: 'Face follow enabled at 100 %.',
  faceFollowOff: 'Face follow disabled.',
  compareRegion: (count: number) => `Compare ${num(count)} photos`,
  compareHeading: (count: number) => `Compare (${num(count)})`,
  compareSync: 'Sync',
  compareSyncLabel: 'Synchronize zoom and pan across photos',
  compareEyeZoom: '100 % eyes',
  compareEyeZoomLabel: 'Zoom to 100 % on each face eye',
  compareFit: 'Fit',
  compareOpenViewer: 'Open in viewer',
  compareRemove: 'Remove from comparison',
  compareWinner: 'Last photo remaining',
  compareEyesOpen: 'Eyes open',
  compareEyesSquinting: 'Squinting',
  compareEyesClosed: 'Eyes closed',
  compareSharpness: (score: number) => `Sharpness ${num(score)}`,
} as const;

export type ViewerTextsEn = typeof EN;
export const VIEWER_TEXTS = translatable('viewer', EN, { de: VIEWER_TEXTS_DE });
