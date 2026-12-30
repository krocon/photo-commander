import { computed, inject, Injectable, signal } from '@angular/core';
import { HOST } from '../backend/host';
import { FsError, toFsError } from '../errors/fs-error';
import { Language, LANGUAGE_HINT_KEY, setLanguage, systemLanguage } from '../i18n/i18n';
import { DEVICE_SETTINGS_KEY, DEVICE_STORE } from './device-store';
import { SettingsApi } from './settings-api';
import {
  acceptsValue,
  DEFAULTS,
  isSettingKey,
  LoadedSettings,
  SCHEMA,
  SettingKey,
  SettingsValues,
  SettingsWarning,
  SETTING_KEYS,
} from './settings.models';

/** Debounce of writes (applied at once, saved a moment later). */
export const SAVE_DELAY_MS = 300;
const DEVICE_VERSION = 1;
/**
 * The user's settings (root store, A35): defaults + `settings.json`. Every change applies at once
 * (consumers read the signals) and is written debounced; only values that differ from the
 * defaults are stored, unknown keys of a newer version are kept.
 *
 * In a browser the settings of the device stay in that browser (`localStorage`), the others
 * belong to the server: a tablet and a PC at the same NAS each keep their own tile size.
 *
 * From comic-commander-tauri `core/settings/settings.store.ts`.
 */
@Injectable({ providedIn: 'root' })
export class SettingsStore {
  private readonly api = inject(SettingsApi);
  private readonly web = inject(HOST) === 'web';
  private readonly device = inject(DEVICE_STORE);

  /** Values that differ from the defaults (and unknown keys). */
  private readonly stored = signal<Readonly<Record<string, unknown>>>({});
  readonly values = computed<SettingsValues>(() => {
    const out: Record<string, unknown> = { ...DEFAULTS };
    for (const [k, v] of Object.entries(this.stored())) {
      if (isSettingKey(k)) out[k] = v;
    }
    return out as unknown as SettingsValues;
  });
  /** Effective UI language (`system` resolved). */
  readonly language = computed<Language>(() => {
    const l = this.values()['general.language'];
    return l === 'system' ? systemLanguage() : l;
  });
  readonly loaded = signal(false);
  /** Problems while loading or saving (codes, translated by the UI). */
  readonly warnings = signal<readonly SettingsWarning[]>([]);
  /** The last save failed. */
  readonly saveError = signal<FsError | null>(null);

  /** `false`: the file is not ours to write (newer version, unreadable). */
  private persist = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private loading: Promise<void> | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor() {
    if (typeof window !== 'undefined') {
      // a change in the last 300 ms before closing still reaches the file
      window.addEventListener('pagehide', () => void this.flush());
    }
    // what this device remembers is there before the backend answers: no flash of English
    if (this.web) {
      this.stored.set(this.readDevice());
      this.apply();
    }
  }

  get<K extends SettingKey>(key: K): SettingsValues[K] {
    return this.values()[key];
  }

  /** True if `key` differs from its default. */
  isChanged(key: SettingKey): boolean {
    return Object.prototype.hasOwnProperty.call(this.stored(), key);
  }

  /** Loads the settings once (later calls wait for the same load). */
  init(): Promise<void> {
    this.loading ??= this.load();
    return this.loading;
  }

  /** (Re)loads. */
  async load(): Promise<void> {
    // the file wins over a change still waiting for its save
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    let loaded: LoadedSettings;
    try {
      loaded = await this.api.load();
    } catch {
      // not read – never overwrite a file we have not seen
      this.persist = false;
      this.warnings.set([{ code: 'unreadable', key: null, file: null }]);
      this.loaded.set(true);
      this.apply();
      return;
    }
    this.persist = loaded.persist;
    const fromBackend = clean(loaded.settings);
    this.stored.set(this.web ? { ...appOnly(fromBackend), ...this.readDevice() } : fromBackend);
    this.warnings.set(loaded.warnings);
    this.loaded.set(true);
    this.apply();
  }

  set<K extends SettingKey>(key: K, value: SettingsValues[K]): void {
    this.setAll({ [key]: value } as Partial<SettingsValues>);
  }

  /** Several at once, with one write; a value that is not valid is left out. */
  setAll(values: Readonly<Partial<SettingsValues>>): void {
    const next = { ...this.stored() };
    for (const key of SETTING_KEYS) {
      const value = values[key];
      if (value === undefined || !acceptsValue(SCHEMA[key], value)) continue;
      if (value === DEFAULTS[key]) delete next[key];
      else next[key] = value;
    }
    this.update(next);
  }

  /** Back to the defaults for these keys (one section of the dialog). */
  reset(keys: readonly SettingKey[]): void {
    const next = { ...this.stored() };
    for (const k of keys) delete next[k];
    this.update(next);
  }

  /** All known settings back to the defaults (unknown keys stay). */
  resetAll(): void {
    this.reset(SETTING_KEYS);
  }

  /** Writes a pending change now. */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
      this.saving = this.saving.then(() => this.write());
    }
    return this.saving;
  }

  dismissWarnings(): void {
    this.warnings.set([]);
    this.saveError.set(null);
  }

  private update(next: Record<string, unknown>): void {
    if (sameSettings(next, this.stored())) return;
    const before = this.stored();
    this.stored.set(next);
    this.apply();
    if (this.web) {
      this.writeDevice(next);
      // nothing for the server changed: no request
      if (sameSettings(appOnly(next), appOnly(before))) return;
    }
    if (!this.persist) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.saving = this.saving.then(() => this.write());
    }, SAVE_DELAY_MS);
  }

  private async write(): Promise<void> {
    try {
      const all = this.stored();
      const warnings = await this.api.save(this.web ? appOnly(all) : all);
      this.saveError.set(null);
      if (warnings.length > 0) this.warnings.update((w) => [...w, ...warnings]);
    } catch (err) {
      this.saveError.set(toFsError(err));
    }
  }

  /** Pushes the values to the plain-function consumers (language of the catalogs). */
  private apply(): void {
    const language = this.language();
    setLanguage(language);
    try {
      this.device?.setItem(LANGUAGE_HINT_KEY, language);
    } catch {
      // blocked site data: the next start shows the language of the system first
    }
  }

  private readDevice(): Record<string, unknown> {
    try {
      const raw = this.device?.getItem(DEVICE_SETTINGS_KEY);
      if (!raw) return {};
      const v = JSON.parse(raw) as { v?: unknown; settings?: unknown };
      if (v.v !== DEVICE_VERSION || !v.settings || typeof v.settings !== 'object') return {};
      return deviceOnly(clean(v.settings as Record<string, unknown>));
    } catch {
      return {};
    }
  }

  private writeDevice(all: Readonly<Record<string, unknown>>): void {
    try {
      this.device?.setItem(
        DEVICE_SETTINGS_KEY,
        JSON.stringify({ v: DEVICE_VERSION, settings: deviceOnly(all) }),
      );
    } catch {
      // full or blocked: the settings live until the page is closed
    }
  }
}

/** Equal by value: two objects made by `update` list the same keys in the same order. */
function sameSettings(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Known keys with invalid values are dropped (Rust sanitised already – defence in depth). */
function clean(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (!isSettingKey(k)) {
      out[k] = v;
    } else if (acceptsValue(SCHEMA[k], v) && v !== DEFAULTS[k]) {
      out[k] = v;
    }
  }
  return out;
}

function isDevice(key: string): boolean {
  return isSettingKey(key) && SCHEMA[key].scope === 'device';
}

function deviceOnly(all: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(all).filter(([k]) => isDevice(k)));
}

/** Everything that is not the device's: the backend's settings and unknown keys. */
function appOnly(all: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(all).filter(([k]) => !isDevice(k)));
}
