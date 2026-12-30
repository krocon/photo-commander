import { bytes, cameraTime, dateTime } from '../../core/i18n/format';
import { PhotoEntry, PhotoInfo, PhotoMeta } from '../../core/photos/photos.models';
import { INSPECTOR_TEXTS as T } from './inspector-texts';

export interface InfoRow {
  /** Key of the label in the catalog. */
  readonly key: RowKey;
  readonly value: string;
  /** Comes from the photo itself and has to be read; the others are known from the list. */
  readonly read: boolean;
}

type RowKey =
  | 'name'
  | 'location'
  | 'size'
  | 'dimensions'
  | 'preview'
  | 'taken'
  | 'modified'
  | 'camera'
  | 'lens'
  | 'focal'
  | 'bias'
  | 'whiteBalance'
  | 'flash'
  | 'colorSpace';

/** `ISO 100 · 35 mm · f/2 · 1/250 s`, as far as the photo tells. */
export function exposureLine(info: PhotoMeta | null): string {
  if (!info) return '';
  return [
    info.iso !== undefined && T.iso(info.iso),
    info.focalMm !== undefined && T.mm(info.focalMm),
    info.aperture !== undefined && T.aperture(info.aperture),
    info.exposure !== undefined && T.seconds(info.exposure),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** What the inspector lists, without the rows that have no value. */
export function infoRows(photo: PhotoEntry, info: PhotoInfo | null): InfoRow[] {
  const rows: InfoRow[] = [];
  const add = (key: RowKey, value: string | null | undefined, read = true) => {
    if (value) rows.push({ key, value, read });
  };
  add('name', photo.name, false);
  add('location', info?.location);
  add('size', bytes(photo.size), false);
  if (info?.width && info.height) {
    // a RAW that cannot be developed is shown through the picture inside it (A19, A42)
    const embedded = photo.format === 'raw' && !info.preview;
    add(embedded ? 'preview' : 'dimensions', pixels(info.width, info.height));
  }
  if (info?.preview) add('preview', pixels(info.preview.width, info.preview.height));
  if (typeof info?.takenMs === 'number') add('taken', cameraTime(info.takenMs));
  if (photo.modifiedMs !== null) add('modified', dateTime(photo.modifiedMs), false);
  if (!info) return rows;
  add('camera', camera(info));
  add('lens', info.lens);
  add('focal', focalLength(info));
  if (info.bias !== undefined) add('bias', bias(info.bias));
  if (info.whiteBalance) add('whiteBalance', T.whiteBalances[info.whiteBalance]);
  if (info.flash !== undefined) add('flash', info.flash ? T.flashOn : T.flashOff);
  add('colorSpace', info.colorSpace);
  return rows;
}

function pixels(width: number, height: number): string {
  return T.pixels(width, height, (width * height) / 1e6);
}

/** Many models start with the name of the maker already. */
function camera({ make, model, camera }: PhotoInfo): string | undefined {
  if (!make || !model) return camera ?? model ?? make;
  const [first] = make.split(' ');
  return model.toLowerCase().startsWith(first.toLowerCase()) ? model : `${make} ${model}`;
}

function focalLength({ focalMm, focal35Mm }: PhotoInfo): string | undefined {
  if (focalMm === undefined) return undefined;
  return focal35Mm === undefined || Math.round(focal35Mm) === Math.round(focalMm)
    ? T.mm(focalMm)
    : T.equivalent(focalMm, focal35Mm);
}

function bias(ev: number): string {
  const size = Math.round(Math.abs(ev) * 10) / 10;
  return T.ev(size === 0 ? '' : ev > 0 ? '+' : '−', size);
}
