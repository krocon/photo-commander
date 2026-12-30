import { Injectable } from '@angular/core';
import { FsError } from '../app/core/errors/fs-error';
import { SettingsApi } from '../app/core/settings/settings-api';
import {
  CacheKind,
  CacheUsage,
  LoadedSettings,
  SettingsWarning,
} from '../app/core/settings/settings.models';

/** Test double of `SettingsApi` (never import in app code): settings in memory, calls recorded. */
@Injectable()
export class FakeSettingsApi extends SettingsApi {
  readonly calls: string[] = [];
  /** What `load` answers; `save` writes here. */
  stored: Record<string, unknown> = {};
  loadWarnings: SettingsWarning[] = [];
  saveWarnings: SettingsWarning[] = [];
  persist = true;
  failLoad: FsError | null = null;
  failSave: FsError | null = null;
  failClear: FsError | null = null;
  failExport: FsError | null = null;
  /** The name chosen in the save dialog; `null`: closed. */
  exportedAs: string | null = 'settings.json';
  /** What `exportToFile` got last. */
  exported = '';
  usage: CacheUsage = { thumbFiles: 0, thumbBytes: 0, previewFiles: 0, previewBytes: 0 };

  load(): Promise<LoadedSettings> {
    this.calls.push('load');
    if (this.failLoad) return Promise.reject(this.failLoad);
    return Promise.resolve({
      settings: { ...this.stored },
      warnings: this.loadWarnings,
      persist: this.persist,
    });
  }

  save(settings: Readonly<Record<string, unknown>>): Promise<readonly SettingsWarning[]> {
    this.calls.push(`save ${JSON.stringify(settings)}`);
    if (this.failSave) return Promise.reject(this.failSave);
    this.stored = { ...settings };
    return Promise.resolve(this.saveWarnings);
  }

  exportToFile(fileName: string, text: string): Promise<string | null> {
    this.calls.push(`export ${fileName}`);
    if (this.failExport) return Promise.reject(this.failExport);
    this.exported = text;
    return Promise.resolve(this.exportedAs);
  }

  cacheUsage(): Promise<CacheUsage> {
    this.calls.push('usage');
    return Promise.resolve(this.usage);
  }

  clearCache(what: CacheKind): Promise<CacheUsage> {
    this.calls.push(`clear ${what}`);
    if (this.failClear) return Promise.reject(this.failClear);
    if (what !== 'previews') this.usage = { ...this.usage, thumbFiles: 0, thumbBytes: 0 };
    if (what !== 'thumbs') this.usage = { ...this.usage, previewFiles: 0, previewBytes: 0 };
    return Promise.resolve(this.usage);
  }

  setWindowTheme(theme: 'light' | 'dark' | 'system'): Promise<void> {
    this.calls.push(`window ${theme}`);
    return Promise.resolve();
  }
}
