import { isBinding } from '../actions/keymap';
import {
  acceptsValue,
  isSettingKey,
  SCHEMA,
  SettingKey,
  SETTING_KEYS,
  SettingsValues,
} from './settings.models';

/**
 * The settings as a file for another computer or browser (A43): made and read here, in both
 * hosts. Pure. The idea is from files-and-folders-tauri and comic-commander-tauri (`format`,
 * `version`), which do this in Rust.
 *
 * In the file is what belongs to a person: every setting of the scope `device` that is no path,
 * also the ones at their default, and the user's own shortcuts. A setting of the backend (the
 * limits of the cache) would do harm elsewhere: a small one empties the cache of a server, a big
 * one fills a small disk.
 *
 * What a file names is set to what it says, so the parts it covers are afterwards as they were
 * when it was made; what it does not name, or names wrongly, stays as it is.
 */
export const SETTINGS_FORMAT = 'photo-commander-settings';
/** Of the format, not of the app. */
const FORMAT_VERSION = 1;
/** Bytes; = `MAX_BYTES` in Rust `settings_export.rs`. */
export const MAX_SETTINGS_FILE = 1024 * 1024;

/** Shortcuts by action id, as in `keymap.json`. */
export type Bindings = Readonly<Record<string, string[]>>;

export interface SettingsFile {
  readonly settings: Readonly<Partial<SettingsValues>>;
  /** `null`: the file says nothing about shortcuts – not the same as "none". */
  readonly keymap: Bindings | null;
  /** Entries left out: unknown, not valid, or never taken from a file. */
  readonly skipped: number;
}

export type SettingsFileProblem = 'too_large' | 'foreign' | 'newer';

export function isPortable(key: SettingKey): boolean {
  return SCHEMA[key].scope === 'device' && SCHEMA[key].type !== 'path';
}

/** `photo-commander-settings-2026-12-30.json`, the day of this place. */
export function settingsFileName(day: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const date = [day.getFullYear(), two(day.getMonth() + 1), two(day.getDate())].join('-');
  return `${SETTINGS_FORMAT}-${date}.json`;
}

export function settingsFileText(from: {
  readonly appVersion: string;
  readonly values: SettingsValues;
  /** `null`: not known. */
  readonly keymap: Bindings | null;
}): string {
  const keys = SETTING_KEYS.filter(isPortable);
  const file = {
    format: SETTINGS_FORMAT,
    version: FORMAT_VERSION,
    appVersion: from.appVersion,
    settings: Object.fromEntries(keys.map((k) => [k, from.values[k]])),
    // entries without effect would only be skipped by the next import
    ...(from.keymap && {
      keymap: Object.fromEntries(
        Object.entries(from.keymap).filter(([id, chords]) => isBinding(id, chords)),
      ),
    }),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/**
 * Reads a file somebody chose: foreign data. Only names we know ourselves get into the result,
 * so nothing in the file can reach a prototype.
 */
export function readSettingsFile(text: string): SettingsFile | SettingsFileProblem {
  if (text.length > MAX_SETTINGS_FILE) return 'too_large';
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return 'foreign';
  }
  if (!isRecord(file) || file['format'] !== SETTINGS_FORMAT) return 'foreign';
  const version = file['version'];
  if (!Number.isInteger(version) || (version as number) < 1) return 'foreign';
  if (version !== FORMAT_VERSION) return 'newer';
  if (!isRecord(file['settings'])) return 'foreign';

  let skipped = 0;
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(file['settings'])) {
    if (isSettingKey(key) && isPortable(key) && acceptsValue(SCHEMA[key], value)) {
      settings[key] = value;
    } else {
      skipped++;
    }
  }
  let keymap: Record<string, string[]> | null = null;
  const bindings = file['keymap'] ?? null;
  if (isRecord(bindings)) {
    keymap = {};
    for (const [id, chords] of Object.entries(bindings)) {
      if (isBinding(id, chords)) keymap[id] = chords;
      else skipped++;
    }
  } else if (bindings !== null) {
    skipped++;
  }
  return { settings: settings as Partial<SettingsValues>, keymap, skipped };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
