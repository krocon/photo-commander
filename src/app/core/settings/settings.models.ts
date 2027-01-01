import type { Language } from '../i18n/languages';
import schemaJson from './settings-schema.json';

/**
 * Settings DTOs and schema (A35). Rust reads the same schema file; keep `SettingsValues` in sync
 * with it (spec). From comic-commander-tauri `core/settings/settings.models.ts`.
 */
export interface SettingsValues {
  'general.language': 'system' | Language;
  'appearance.theme': 'dark' | 'light' | 'system';
  /** Photos of all folders below, too. */
  'library.recursive': boolean;
  /** Opaque path of the folder opened last; not shown in the dialog. */
  'library.lastFolder': string;
  'library.sort': 'name' | 'taken' | 'modified' | 'size' | 'rating';
  'library.sortDesc': boolean;
  /** The wanted width of a tile in px; tiles are stretched to fill the row. */
  'grid.tileWidth': number;
  /** `contain`: the whole photo; `cover`: the tile is filled. */
  'grid.fit': 'contain' | 'cover';
  /** Rows of photos in their own shapes instead of even tiles (A44). */
  'grid.justified': boolean;
  'grid.names': boolean;
  /** The format on every tile that is no JPEG. */
  'grid.badges': boolean;
  /** Ratings, colour labels and rejected badges on grid tiles. */
  'grid.tagBadges': boolean;
  /** Collapse variants of the same photo onto one stacked tile (E25). */
  'grid.stackVariants': boolean;
  /** Tiles for the folders in a folder. */
  'grid.folders': boolean;
  /** Advance to the next photo automatically after tagging (E22). */
  'tagging.autoAdvance': boolean;
  'layout.sidebar': boolean;
  'layout.inspector': boolean;
  'layout.sidebarWidth': number;
  'layout.inspectorWidth': number;
  'layout.inspectorHistogram': boolean;
  'viewer.filmstrip': boolean;
  'viewer.pinToolbar': boolean;
  /** What `Space` does in the large view (E7). */
  'viewer.space': 'slideshow' | 'next';
  /** Seconds per photo of the slide show. */
  'viewer.interval': '3' | '5' | '10';
  'editor.soloSections': boolean;
  'editor.defaultExportFormat': 'jpeg' | 'png' | 'webp' | 'tiff';
  'editor.defaultExportQuality': number;
  'editor.defaultExportSubfolder': string;
  'cache.thumbsGiB': number;
  'cache.previewsGiB': number;
}

export type SettingKey = keyof SettingsValues;

/** `device`: belongs to this screen – in a browser it stays there; `app`: the backend's. */
export type SettingScope = 'device' | 'app';

interface SpecBase {
  readonly scope: SettingScope;
}
export type SettingSpec = SpecBase &
  (
    | { readonly type: 'bool'; readonly default: boolean }
    | { readonly type: 'enum'; readonly values: readonly string[]; readonly default: string }
    | { readonly type: 'int'; readonly min: number; readonly max: number; readonly default: number }
    | { readonly type: 'path'; readonly maxLength: number; readonly default: string }
    | { readonly type: 'string'; readonly maxLength: number; readonly default: string }
  );

export const SCHEMA = schemaJson as unknown as Readonly<Record<SettingKey, SettingSpec>>;
export const SETTING_KEYS = Object.keys(SCHEMA) as SettingKey[];

export const DEFAULTS: SettingsValues = Object.fromEntries(
  SETTING_KEYS.map((k) => [k, SCHEMA[k].default]),
) as unknown as SettingsValues;

/** Same rules as Rust `Spec::accepts`. */
export function acceptsValue(spec: SettingSpec, v: unknown): boolean {
  switch (spec.type) {
    case 'bool':
      return typeof v === 'boolean';
    case 'enum':
      return typeof v === 'string' && spec.values.includes(v);
    case 'int':
      return Number.isInteger(v) && (v as number) >= spec.min && (v as number) <= spec.max;
    case 'path':
      return typeof v === 'string' && v.length <= spec.maxLength && !/\p{Cc}/u.test(v);
    case 'string': {
      if (typeof v !== 'string') return false;
      const trimmed = v.trim();
      return (
        trimmed.length > 0 &&
        trimmed !== '.' &&
        trimmed !== '..' &&
        !v.includes('/') &&
        !v.includes('\\') &&
        v.length <= spec.maxLength &&
        !/\p{Cc}/u.test(v)
      );
    }
  }
}

export function isSettingKey(key: string): key is SettingKey {
  return Object.prototype.hasOwnProperty.call(SCHEMA, key);
}

export type SettingsWarningCode =
  'broken' | 'unreadable' | 'newer_version' | 'invalid_value' | 'unknown_dropped';

/** = Rust `settings::SettingsWarning`. */
export interface SettingsWarning {
  readonly code: SettingsWarningCode | string;
  readonly key: string | null;
  /** A file name (never a path). */
  readonly file: string | null;
}

/** = Rust `settings::LoadedSettings`. */
export interface LoadedSettings {
  /** Values that differ from the defaults (plus unknown keys of a newer version). */
  readonly settings: Readonly<Record<string, unknown>>;
  readonly warnings: readonly SettingsWarning[];
  /** `false`: the file is not ours to write (newer version, unreadable). */
  readonly persist: boolean;
}

/** = Rust `model::CacheUsage`. */
export interface CacheUsage {
  readonly thumbFiles: number;
  readonly thumbBytes: number;
  readonly previewFiles: number;
  readonly previewBytes: number;
}

export type CacheKind = 'thumbs' | 'previews' | 'all';
