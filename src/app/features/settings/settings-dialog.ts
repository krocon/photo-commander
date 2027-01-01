import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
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
import { Icon } from '../../shared/icon';
import { LibraryStore } from '../library/library.store';
import { scopeOf, Section, SECTION_KEYS, SECTIONS, ShownKey } from './settings-rows';
import { SETTINGS_TEXTS } from './settings-texts';

const CACHES = ['thumbs', 'previews'] as const;
type Cache = (typeof CACHES)[number];
export type SettingsCategory = Section | 'data';

const CATEGORIES: readonly SettingsCategory[] = [...SECTIONS, 'data'];

/**
 * Wide, categorized & searchable settings dialog. Every change takes effect immediately and is
 * persisted debounced by {@link SettingsStore}.
 */
@Component({
  selector: 'app-settings-dialog',
  imports: [Icon, Modal],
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
  private readonly searchField = viewChild<ElementRef<HTMLInputElement>>('searchField');
  protected readonly web = inject(HOST) === 'web';
  protected readonly actions = inject(ActionService);
  protected readonly transfer = ['app.exportSettings', 'app.importSettings'] as const;
  protected readonly t = SETTINGS_TEXTS;
  protected readonly caches = CACHES;
  protected readonly categories = CATEGORIES;
  protected readonly sections = SECTIONS.map((id) => ({
    id,
    scope: scopeOf(id),
    rows: SECTION_KEYS[id].map((key: ShownKey) => ({ key, spec: SCHEMA[key] })),
  }));

  /** Active left-sidebar category (used whenever no search query is active). */
  protected readonly activeCategory = signal<SettingsCategory>('general');
  /** Live search query across all settings labels, hints, options and categories. */
  protected readonly query = signal('');

  /** Normalized multi-word query tokens. */
  protected readonly queryTerms = computed(() =>
    this.query().trim().normalize('NFC').toLocaleLowerCase().split(/\s+/).filter(Boolean),
  );
  protected readonly searching = computed(() => this.queryTerms().length > 0);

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

  /** Total matching items across all sections while searching. */
  protected readonly searchMatchCount = computed(() => {
    const terms = this.queryTerms();
    if (terms.length === 0) return 0;
    let count = 0;
    for (const s of this.sections) {
      for (const r of s.rows) {
        if (this.rowMatches(s.id, r.key)) count++;
      }
      if (s.id === 'cache') {
        for (const c of this.caches) {
          if (this.cacheMatches(c)) count++;
        }
      }
    }
    if (this.transferMatches()) count++;
    if (this.readOnlyMatches()) count++;
    return count;
  });

  constructor() {
    this.api.cacheUsage().then(
      (usage) => this.usage.set(usage),
      (e) => this.cacheError.set(`${this.t.usageFailed} ${describeFsError(toFsError(e))}`),
    );
  }

  // --- categories & search

  protected categoryLabel(id: SettingsCategory): string {
    return id === 'data' ? this.t.dataCategory : this.t.sections[id];
  }

  protected categoryChanged(id: SettingsCategory): boolean {
    return id !== 'data' && this.changed(id);
  }

  protected selectCategory(id: SettingsCategory): void {
    this.activeCategory.set(id);
    if (this.query()) this.query.set('');
  }

  protected onCategoryKey(e: KeyboardEvent, index: number): void {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const last = this.categories.length - 1;
    const next = {
      ArrowUp: index === 0 ? last : index - 1,
      ArrowDown: index === last ? 0 : index + 1,
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      Home: 0,
      End: last,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    this.selectCategory(this.categories[next]);
    const list = (e.currentTarget as HTMLElement).parentElement;
    list?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  protected onSearchInput(e: Event): void {
    this.query.set((e.target as HTMLInputElement).value);
  }

  protected onSearchKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || !this.query()) return;
    // First Esc clears the search query; second Esc closes the modal.
    e.preventDefault();
    e.stopPropagation();
    this.query.set('');
  }

  protected clearSearch(): void {
    this.query.set('');
    this.searchField()?.nativeElement.focus();
  }

  protected sectionMatches(id: Section): boolean {
    if (!this.searching()) return true;
    const sec = this.sections.find((s) => s.id === id);
    if (!sec) return false;
    if (sec.rows.some((r) => this.rowMatches(id, r.key))) return true;
    return id === 'cache' && this.caches.some((c) => this.cacheMatches(c));
  }

  protected dataMatches(): boolean {
    if (!this.searching()) return true;
    return this.transferMatches() || this.readOnlyMatches();
  }

  protected categoryHasMatches(id: SettingsCategory): boolean {
    return id === 'data' ? this.dataMatches() : this.sectionMatches(id);
  }

  protected sectionVisible(id: Section): boolean {
    return this.searching() ? this.sectionMatches(id) : this.activeCategory() === id;
  }

  protected dataVisible(): boolean {
    return this.searching() ? this.dataMatches() : this.activeCategory() === 'data';
  }

  protected rowMatches(section: Section, key: ShownKey): boolean {
    const terms = this.queryTerms();
    if (terms.length === 0) return true;
    const spec = SCHEMA[key];
    const parts: string[] = [this.t.sections[section], this.t.labels[key], this.hint(key)];
    if (spec.type === 'enum') {
      for (const v of spec.values) parts.push(this.option(key, v));
    }
    return this.matchesTerms(parts, terms);
  }

  protected cacheMatches(cache: Cache): boolean {
    const terms = this.queryTerms();
    if (terms.length === 0) return true;
    return this.matchesTerms(
      [this.t.sections.cache, this.t.clear[cache], this.t.clearQuestion[cache]],
      terms,
    );
  }

  protected transferMatches(): boolean {
    const terms = this.queryTerms();
    if (terms.length === 0) return true;
    return this.matchesTerms(
      [
        this.t.dataCategory,
        this.t.transfer.title,
        this.t.transfer.intro,
        ...this.transfer.map((id) => this.actions.def(id)?.label ?? ''),
      ],
      terms,
    );
  }

  protected readOnlyMatches(): boolean {
    const terms = this.queryTerms();
    if (terms.length === 0) return true;
    return this.matchesTerms([this.t.dataCategory, this.t.readOnlyTitle, this.t.readOnly], terms);
  }

  private matchesTerms(parts: readonly string[], terms: readonly string[]): boolean {
    const haystack = parts.join(' ').normalize('NFC').toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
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
    this.focus('.search-input');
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
