import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  signal,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { HOST } from '../../core/backend/host';
import { describeFsError, FsError, toFsError } from '../../core/errors/fs-error';
import { LANGUAGES, matchLanguage } from '../../core/i18n/languages';
import { SettingsApi } from '../../core/settings/settings-api';
import {
  acceptsValue,
  CacheUsage,
  SCHEMA,
  SettingKey,
  SettingsValues,
  SettingsWarning,
} from '../../core/settings/settings.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { LibraryStore } from '../library/library.store';
import { scopeOf, Section, SECTION_KEYS, SECTIONS, ShownKey } from './settings-rows';
import { SETTINGS_TEXTS } from './settings-texts';

const CACHES = ['thumbs', 'previews'] as const;
type Cache = (typeof CACHES)[number];

/**
 * Settings, all on one page. Every change is in force at once, the store writes it a moment
 * later. From comic-commander-tauri `features/settings/settings-dialog.ts`.
 */
@Component({
  selector: 'app-settings-dialog',
  imports: [Modal],
  templateUrl: './settings-dialog.html',
  styleUrl: './settings-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SettingsDialog {
  protected readonly dialogs = inject(DialogService);
  protected readonly store = inject(SettingsStore);
  private readonly api = inject(SettingsApi);
  private readonly library = inject(LibraryStore);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly web = inject(HOST) === 'web';
  protected readonly actions = inject(ActionService);
  protected readonly transfer = ['app.exportSettings', 'app.importSettings'] as const;
  protected readonly t = SETTINGS_TEXTS;
  protected readonly caches = CACHES;
  protected readonly sections = SECTIONS.map((id) => ({
    id,
    scope: scopeOf(id),
    rows: SECTION_KEYS[id].map((key: ShownKey) => ({ key, spec: SCHEMA[key] })),
  }));

  /** For the live region: what a button just did. */
  protected readonly message = signal('');
  protected readonly usage = signal<CacheUsage | null>(null);
  /** The cache could not be measured or cleared. */
  protected readonly cacheError = signal('');
  /** The cache somebody wants to clear: asked once more, in place. */
  protected readonly asking = signal<Cache | null>(null);
  private busy = false;

  protected readonly problems = computed(() => {
    const error = this.store.saveError();
    return [
      ...this.store.warnings().map((w) => this.describe(w)),
      ...(error ? [this.failed(this.t.saveFailed, error)] : []),
    ];
  });

  constructor() {
    this.api.cacheUsage().then(
      (usage) => this.usage.set(usage),
      (e) => this.cacheError.set(`${this.t.usageFailed} ${describeFsError(toFsError(e))}`),
    );
  }

  // --- rows

  protected hint(key: ShownKey): string {
    const hint = (this.t.hints as Partial<Record<ShownKey, string>>)[key];
    const spec = SCHEMA[key];
    const range =
      spec.type === 'int' && key !== 'grid.tileWidth' ? this.t.range(spec.min, spec.max) : '';
    return [hint, range].filter(Boolean).join(' ');
  }

  protected option(key: ShownKey, value: string): string {
    const texts = (this.t.options as Partial<Record<ShownKey, Record<string, string>>>)[key];
    const language = this.languageOf(key, value);
    return texts?.[value] ?? (language ? LANGUAGES[language] : value);
  }

  protected languageOf(key: ShownKey, value: string) {
    return key === 'general.language' ? matchLanguage(value) : undefined;
  }

  protected value(key: ShownKey): SettingsValues[ShownKey] {
    return this.store.values()[key];
  }

  protected setBool(key: ShownKey, e: Event): void {
    const on = (e.target as HTMLInputElement).checked;
    // the folder is read again with or without its subfolders
    if (key === 'library.recursive') this.setRecursive(on);
    else this.store.set(key, on as never);
  }

  protected setEnum(key: ShownKey, e: Event): void {
    this.store.set(key, (e.target as HTMLSelectElement).value as never);
  }

  /** A number out of range is not taken; the field says so and falls back when it is left. */
  protected setInt(key: ShownKey, e: Event): void {
    const input = e.target as HTMLInputElement;
    const n = input.value.trim() === '' ? NaN : Number(input.value);
    const ok = acceptsValue(SCHEMA[key], n);
    input.setAttribute('aria-invalid', String(!ok));
    if (ok) this.store.set(key, n as never);
  }

  protected restoreInt(key: ShownKey, e: Event): void {
    const input = e.target as HTMLInputElement;
    input.value = String(this.value(key));
    input.setAttribute('aria-invalid', 'false');
  }

  protected setString(key: ShownKey, e: Event): void {
    const input = e.target as HTMLInputElement;
    const val = input.value;
    const ok = acceptsValue(SCHEMA[key], val);
    input.setAttribute('aria-invalid', String(!ok));
    if (ok) this.store.set(key, val as never);
  }

  protected restoreString(key: ShownKey, e: Event): void {
    const input = e.target as HTMLInputElement;
    input.value = String(this.value(key));
    input.setAttribute('aria-invalid', 'false');
  }

  protected changed(section: Section): boolean {
    return SECTION_KEYS[section].some((k: ShownKey) => this.store.isChanged(k));
  }

  protected reset(section: Section): void {
    if (!this.changed(section)) return;
    const keys: readonly SettingKey[] = SECTION_KEYS[section];
    if (section === 'library') this.setRecursive(false);
    this.store.reset(keys);
    this.message.set(this.t.resetDone(this.t.sections[section]));
  }

  private setRecursive(on: boolean): void {
    if (on !== this.library.recursive()) void this.library.toggleRecursive();
  }

  // --- cache

  protected usageOf(cache: Cache, u: CacheUsage): string {
    return cache === 'thumbs'
      ? this.t.usage.thumbs(u.thumbFiles, u.thumbBytes)
      : this.t.usage.previews(u.previewFiles, u.previewBytes);
  }

  protected ask(cache: Cache): void {
    this.message.set('');
    this.cacheError.set('');
    this.asking.set(cache);
    this.focus('#pc-clear-yes');
  }

  /** Back to the button that asked. */
  protected answered(): void {
    const cache = this.asking();
    this.asking.set(null);
    this.focus(`#pc-clear-${cache}`);
  }

  protected onQuestionKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    // the first Esc is for the question, the next one for the dialog
    e.preventDefault();
    e.stopPropagation();
    this.answered();
  }

  protected async clear(cache: Cache): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.usage.set(await this.api.clearCache(cache));
      this.message.set(this.t.cleared);
    } catch (e) {
      this.cacheError.set(this.failed(this.t.clearFailed, toFsError(e)));
    } finally {
      this.busy = false;
      if (this.asking() === cache) this.answered();
    }
  }

  // --- problems

  protected dismiss(): void {
    this.store.dismissWarnings();
    // the button is gone, the keyboard must stay in the dialog
    this.focus('.section select');
  }

  private describe(w: SettingsWarning): string {
    const texts = this.t.problems;
    switch (w.code) {
      case 'broken':
        return texts.broken(w.file ?? '');
      case 'invalid_value':
        return texts.invalid_value(
          (this.t.labels as Record<string, string>)[w.key ?? ''] ?? w.key ?? '–',
        );
      case 'unreadable':
      case 'newer_version':
      case 'unknown_dropped':
        return texts[w.code];
      default:
        return texts.other;
    }
  }

  private failed(what: string, error: FsError): string {
    const why = (this.t.writeErrors as Partial<Record<string, string>>)[error.code];
    return `${what} ${why ?? describeFsError(error)}`;
  }

  private focus(selector: string): void {
    afterNextRender(() => this.host.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }
}
