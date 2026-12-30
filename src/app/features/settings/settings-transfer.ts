import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';
import { AboutApi } from '../../core/about/about-api';
import { ActionService } from '../../core/actions/action.service';
import { HOST } from '../../core/backend/host';
import { downloadText } from '../../core/download';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import { KeymapApi } from '../../core/menu/menu-api';
import { SettingsApi } from '../../core/settings/settings-api';
import {
  Bindings,
  MAX_SETTINGS_FILE,
  readSettingsFile,
  settingsFileName,
  SettingsFileProblem,
  settingsFileText,
} from '../../core/settings/settings-file';
import { SettingsValues } from '../../core/settings/settings.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { NoticeService } from '../../shared/notices';
import { LibraryStore } from '../library/library.store';
import { SETTINGS_TEXTS } from './settings-texts';

/** What an import would do; nothing has changed yet. */
export interface ImportPlan {
  readonly fileName: string;
  readonly settings: Readonly<Partial<SettingsValues>>;
  /** The shortcuts to be written; `null`: they stay, or are the same already. */
  readonly keymap: Bindings | null;
  /** There are shortcuts of the user that go. */
  readonly replacesShortcuts: boolean;
  /** The file has other shortcuts than the server, and a browser does not change those. */
  readonly shortcutsStay: boolean;
  readonly taken: { readonly settings: number; readonly shortcuts: number };
  readonly skipped: number;
}

export type ImportProblem = SettingsFileProblem | 'unreadable' | 'nothing';

/**
 * Exports and imports the settings (A43). A browser downloads the file; the desktop app asks with
 * the dialog of the system, and Rust writes. Reading works the same way in both: the page reads
 * the file somebody chose. Imported values go through the stores, like changes made by hand.
 */
@Injectable({ providedIn: 'root' })
export class SettingsTransfer {
  private readonly store = inject(SettingsStore);
  private readonly api = inject(SettingsApi);
  private readonly keymapApi = inject(KeymapApi);
  private readonly about = inject(AboutApi);
  private readonly actions = inject(ActionService);
  private readonly library = inject(LibraryStore);
  private readonly notices = inject(NoticeService);
  private readonly doc = inject(DOCUMENT);
  private readonly web = inject(HOST) === 'web';
  private readonly t = SETTINGS_TEXTS;
  private exporting = false;

  async export(): Promise<void> {
    if (this.exporting) return;
    this.exporting = true;
    try {
      const [app, own] = await Promise.all([this.about.appInfo(), this.keymapApi.loadOverrides()]);
      const name = settingsFileName(new Date());
      const text = settingsFileText({
        appVersion: app.version,
        values: this.store.values(),
        // a damaged file: better to say nothing than "no shortcuts"
        keymap: own.warning ? null : own.bindings,
      });
      const saved = await this.save(name, text);
      if (saved !== null) this.notices.show(this.t.transfer.exported(saved));
    } catch (e) {
      this.notices.show(this.failed(this.t.transfer.exportFailed, e), 'error');
    } finally {
      this.exporting = false;
    }
  }

  /** Looks at a file somebody chose. */
  async read(file: File): Promise<ImportPlan | ImportProblem> {
    if (file.size > MAX_SETTINGS_FILE) return 'too_large';
    let text: string;
    try {
      text = await file.text();
    } catch {
      return 'unreadable';
    }
    const content = readSettingsFile(text);
    if (typeof content === 'string') return content;

    const { settings, keymap } = content;
    const now = keymap && (await this.shortcutsNow());
    const other = keymap !== null && !sameBindings(keymap, now);
    const shortcuts = Object.keys(keymap ?? {}).length;
    const stay = other && this.web;
    const plan: ImportPlan = {
      fileName: file.name,
      settings,
      keymap: other && !this.web ? keymap : null,
      replacesShortcuts: other && !this.web && Object.keys(now ?? {}).length > 0,
      shortcutsStay: stay,
      taken: { settings: Object.keys(settings).length, shortcuts: stay ? 0 : shortcuts },
      skipped: content.skipped + (stay ? shortcuts : 0),
    };
    const nothing = plan.taken.settings === 0 && plan.taken.shortcuts === 0 && !plan.keymap;
    return nothing ? 'nothing' : plan;
  }

  /** `null` = done; else why nothing was changed. */
  async apply(plan: ImportPlan): Promise<string | null> {
    // first what can fail
    if (plan.keymap) {
      try {
        await this.keymapApi.saveOverrides(plan.keymap);
      } catch (e) {
        return this.failed(this.t.transfer.shortcutsFailed, e);
      }
      await this.actions.loadOverrides();
    }
    const { 'library.recursive': recursive, ...rest } = plan.settings;
    this.store.setAll(rest);
    // the folder is read again with or without its subfolders
    if (recursive !== undefined && recursive !== this.library.recursive()) {
      void this.library.toggleRecursive();
    }
    await this.store.flush();
    const error = this.store.saveError();
    if (error) {
      this.notices.show(this.failed(this.t.saveFailed, error), 'error');
    } else {
      const { settings, shortcuts } = plan.taken;
      this.notices.show(this.t.transfer.imported(settings, shortcuts, plan.skipped));
    }
    return null;
  }

  /** The name of the file, `null` = the dialog was closed. */
  private save(name: string, text: string): Promise<string | null> {
    if (!this.web) return this.api.exportToFile(name, text);
    downloadText(this.doc, name, text);
    return Promise.resolve(name);
  }

  /** `null` = not known. */
  private async shortcutsNow(): Promise<Bindings | null> {
    try {
      const own = await this.keymapApi.loadOverrides();
      return own.warning ? null : own.bindings;
    } catch {
      return null;
    }
  }

  private failed(what: string, thrown: unknown): string {
    const error = toFsError(thrown);
    const why = (this.t.transfer.writeErrors as Partial<Record<string, string>>)[error.code];
    return `${what} ${why ?? describeFsError(error)}`;
  }
}

function sameBindings(a: Bindings, b: Bindings | null): boolean {
  const text = (x: Bindings) =>
    JSON.stringify(Object.entries(x).sort(([m], [n]) => (m < n ? -1 : 1)));
  return b !== null && text(a) === text(b);
}
