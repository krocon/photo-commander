import { inject, Injectable } from '@angular/core';
import { call } from '../backend/call';
import { HOST } from '../backend/host';
import { CacheKind, CacheUsage, LoadedSettings, SettingsWarning } from './settings.models';

/**
 * Typed facade of the settings commands (A35). Rejects with an `FsError`. Without a binding the
 * settings live in memory – every view reads them, and a test that does not care about them
 * needs no provider; tests that do bind `FakeSettingsApi`, the app binds `BackendSettingsApi`.
 */
@Injectable({ providedIn: 'root', useFactory: () => new MemorySettingsApi() })
export abstract class SettingsApi {
  abstract load(): Promise<LoadedSettings>;
  /** Writes the values that differ from the defaults; resolves with what Rust dropped. */
  abstract save(settings: Readonly<Record<string, unknown>>): Promise<readonly SettingsWarning[]>;
  abstract cacheUsage(): Promise<CacheUsage>;
  /** Empties a cache of the app; resolves with what is left. */
  abstract clearCache(what: CacheKind): Promise<CacheUsage>;
  /** Desktop: the title bar follows the scheme. */
  abstract setWindowTheme(theme: 'light' | 'dark' | 'system'): Promise<void>;
}

@Injectable()
export class BackendSettingsApi extends SettingsApi {
  private readonly host = inject(HOST);

  load(): Promise<LoadedSettings> {
    return call<LoadedSettings>('load_settings');
  }

  save(settings: Readonly<Record<string, unknown>>): Promise<readonly SettingsWarning[]> {
    return call<SettingsWarning[]>('save_settings', { settings });
  }

  cacheUsage(): Promise<CacheUsage> {
    return call<CacheUsage>('cache_usage');
  }

  clearCache(what: CacheKind): Promise<CacheUsage> {
    return call<CacheUsage>('clear_cache', { what });
  }

  setWindowTheme(theme: 'light' | 'dark' | 'system'): Promise<void> {
    // a browser has no title bar of ours
    return this.host === 'desktop' ? call<void>('set_window_theme', { theme }) : Promise.resolve();
  }
}

/** No persistence: the defaults, changes until the page is closed. */
export class MemorySettingsApi extends SettingsApi {
  private stored: Record<string, unknown> = {};

  load(): Promise<LoadedSettings> {
    return Promise.resolve({ settings: { ...this.stored }, warnings: [], persist: true });
  }

  save(settings: Readonly<Record<string, unknown>>): Promise<readonly SettingsWarning[]> {
    this.stored = { ...settings };
    return Promise.resolve([]);
  }

  cacheUsage(): Promise<CacheUsage> {
    return Promise.resolve({ thumbFiles: 0, thumbBytes: 0, previewFiles: 0, previewBytes: 0 });
  }

  clearCache(): Promise<CacheUsage> {
    return this.cacheUsage();
  }

  setWindowTheme(): Promise<void> {
    return Promise.resolve();
  }
}
