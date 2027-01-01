import {
  Capabilities,
  FolderListing,
  FolderNode,
  FolderRef,
} from '../app/core/library/library.models';
import {
  OpenedFolder,
  PhotoEntry,
  PhotoFormat,
  PhotoInfo,
  ScanStats,
} from '../app/core/photos/photos.models';
import { EMPTY_TAGS, ItemState, PhotoTags } from '../app/core/sidecar/sidecar.models';

/** Test data. Paths look like paths, but nothing may read them as such. */
const RAW = new Set(['NEF', 'CR3', 'ARW', 'DNG']);

export function photo(name: string, extra: Partial<PhotoEntry> = {}): PhotoEntry {
  const ext = name.slice(name.lastIndexOf('.') + 1).toUpperCase();
  const format: PhotoFormat = RAW.has(ext)
    ? 'raw'
    : ext === 'JPG'
      ? 'jpeg'
      : (ext.toLowerCase() as PhotoFormat);
  const id = extra.id ?? `id-${name}`;
  return {
    id,
    sourceId: extra.sourceId ?? id,
    variant: null,
    name,
    rel: name,
    ext,
    format,
    size: 1000,
    modifiedMs: 1_700_000_000_000,
    ...extra,
  };
}

/** Development variant of `base` (`"01"`, `"02"`, …). */
export function variantPhoto(
  base: PhotoEntry,
  variant: string,
  extra: Partial<PhotoEntry> = {},
): PhotoEntry {
  const id = extra.id ?? `${base.sourceId}.v${variant}`;
  return {
    ...base,
    id,
    sourceId: base.sourceId,
    variant,
    ...extra,
  };
}

/** `IMG_0001.jpg` … */
export function photos(count: number): PhotoEntry[] {
  return Array.from({ length: count }, (_, i) =>
    photo(`IMG_${String(i + 1).padStart(4, '0')}.jpg`),
  );
}

export function folder(path: string, count: number | null = null): FolderNode {
  return { ...ref(path), photos: count };
}

export function ref(path: string): FolderRef {
  return { path, name: path.slice(path.lastIndexOf('/') + 1) };
}

export function listing(path: string, folders: readonly FolderNode[] = []): FolderListing {
  return { path, location: path.slice(1), parent: null, folders, truncated: false };
}

export function openedFolder(path: string, recursive = false, scanId = 'scan-1'): OpenedFolder {
  const parts = path.split('/').filter(Boolean);
  const crumbs = parts.map((_, i) => ref(`/${parts.slice(0, i + 1).join('/')}`));
  return { scanId, folder: ref(path), crumbs, parent: crumbs.at(-2)?.path ?? null, recursive };
}

export function stats(extra: Partial<ScanStats> = {}): ScanStats {
  return {
    photos: 0,
    dirs: 1,
    unreadableDirs: 0,
    skipped: 0,
    truncated: false,
    durationMs: 1,
    ...extra,
  };
}

export function photoInfo(extra: Partial<PhotoInfo> = {}): PhotoInfo {
  return { location: '/photos/x.jpg', width: 3840, height: 2533, takenMs: null, ...extra };
}

export function capabilities(extra: Partial<Capabilities> = {}): Capabilities {
  return { writable: false, canPick: false, canExportToFolder: false, ...extra };
}

export function photoTags(extra: Partial<PhotoTags> = {}): PhotoTags {
  return { ...EMPTY_TAGS, ...extra };
}

export function itemState(
  id: string,
  tags: Partial<PhotoTags> = {},
  extra: Partial<Omit<ItemState, 'id' | 'tags'>> = {},
): ItemState {
  return { id, tags: photoTags(tags), opCount: 0, ...extra };
}
