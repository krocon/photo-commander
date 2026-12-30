import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { describeFsError } from '../../core/errors/fs-error';
import { FolderRef } from '../../core/library/library.models';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { Icon } from '../../shared/icon';
import { searchable } from '../photos/photo-filter';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { FolderCache } from './folder-cache';
import { LIBRARY_TEXTS } from './library-texts';
import { LibraryStore } from './library.store';

const PAGE = 10;

/**
 * Chooses a folder of the server; a browser has no dialog for the disks of the server. From
 * comic-commander-tauri `features/folders/folder-picker.ts`. It goes down from the start folders
 * and offers only what `list_folders` returns.
 *
 * A list (WAI-ARIA APG "listbox"): ↑/↓/PgUp/PgDn/Home/End move, a letter jumps to the next folder
 * that begins with it, Enter or → goes in, Backspace or ← goes up. "Open" shows the marked
 * folder, without one the folder whose list is shown – the button names it.
 */
@Component({
  selector: 'app-folder-picker',
  imports: [Icon, Modal],
  templateUrl: './folder-picker.html',
  styleUrl: './folder-picker.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FolderPicker {
  private readonly library = inject(LibraryStore);
  private readonly cache = inject(FolderCache);
  private readonly dialogs = inject(DialogService);
  private readonly layout = inject(LayoutStore);
  private readonly list = viewChild.required<ElementRef<HTMLElement>>('list');
  protected readonly t = LIBRARY_TEXTS;

  /** The way from a start folder to the place whose folders are listed; `[]` = the start folders. */
  private readonly trail = signal<readonly FolderRef[]>([]);
  /** Path of the marked folder; its list may still be on the way. */
  private readonly marked = signal<string | null>(null);

  protected readonly place = computed(() => this.trail().at(-1) ?? null);
  private readonly listing = computed(() => {
    const place = this.place();
    return place ? this.cache.listing(place.path) : undefined;
  });
  protected readonly folders = computed<readonly FolderRef[]>(() =>
    this.place() ? (this.listing()?.folders ?? []) : this.library.roots(),
  );
  /** The place of the mark in the list, `-1` = none. */
  protected readonly active = computed(() =>
    this.folders().findIndex((f) => f.path === this.marked()),
  );
  protected readonly truncated = computed(() => this.listing()?.truncated === true);
  protected readonly error = computed(() => {
    const place = this.place();
    const error = place && !this.listing() ? this.cache.error(place.path) : undefined;
    return error ? describeFsError(error) : '';
  });
  protected readonly reading = computed(
    () => this.place() !== null && !this.listing() && !this.error(),
  );
  protected readonly placeName = computed(() => this.place()?.name ?? this.t.pickerTop);
  protected readonly wayHere = computed(() =>
    this.trail()
      .map((f) => f.name)
      .join(' › '),
  );
  /** What "Open" shows. */
  protected readonly target = computed(() => this.folders()[this.active()] ?? this.place());

  constructor() {
    this.startAt(inject(PhotosStore).opened()?.crumbs ?? []);
    effect(() => {
      const place = this.place();
      if (place) untracked(() => void this.cache.load(place.path));
    });
    afterRenderEffect(() => {
      const option = this.list().nativeElement.querySelector(`#${optionId(this.active())}`);
      option?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  protected readonly optionId = optionId;

  /** Beside the folder that is shown now, with the mark on it. */
  private startAt(crumbs: readonly FolderRef[]): void {
    const roots = this.library.roots();
    const above = crumbs.slice(0, -1);
    // one start folder: a list with one entry would only be in the way
    if (above.length === 0 && roots.length === 1) {
      this.trail.set(roots);
      return;
    }
    this.trail.set(above);
    this.marked.set(crumbs.at(-1)?.path ?? null);
  }

  protected mark(index: number): void {
    const folders = this.folders();
    const folder = folders[Math.min(folders.length - 1, Math.max(0, index))];
    if (folder) this.marked.set(folder.path);
  }

  protected enter(index: number): void {
    const folder = this.folders()[index];
    if (!folder) return;
    this.trail.update((trail) => [...trail, folder]);
    this.marked.set(null);
    this.list().nativeElement.focus();
  }

  protected up(): void {
    const from = this.place();
    if (!from) return;
    this.trail.update((trail) => trail.slice(0, -1));
    this.marked.set(from.path);
    this.list().nativeElement.focus();
  }

  protected retry(): void {
    const place = this.place();
    if (place) void this.cache.load(place.path, true);
    this.list().nativeElement.focus();
  }

  protected open(): void {
    const target = this.target();
    if (!target) return;
    this.dialogs.close({ restoreFocus: false });
    void this.library.open(target.path);
    this.layout.focusGrid();
  }

  protected close(): void {
    this.dialogs.close();
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const at = this.active();
    switch (e.key) {
      case 'ArrowDown':
        this.mark(at + 1);
        break;
      case 'ArrowUp':
        this.mark(at < 0 ? this.folders().length - 1 : at - 1);
        break;
      case 'PageDown':
        this.mark(at + PAGE);
        break;
      case 'PageUp':
        this.mark(at - PAGE);
        break;
      case 'Home':
        this.mark(0);
        break;
      case 'End':
        this.mark(this.folders().length - 1);
        break;
      case 'Enter':
        // nothing marked and nothing to go into: this is the folder somebody looked for
        if (at < 0 && !this.reading() && !this.error() && !this.folders().length) this.open();
        else this.enter(at);
        break;
      case 'ArrowRight':
        this.enter(at);
        break;
      case 'Backspace':
      case 'ArrowLeft':
        this.up();
        break;
      default:
        if (e.key.length !== 1 || e.key === ' ') return;
        this.jumpTo(e.key);
    }
    e.preventDefault();
    e.stopPropagation();
  }

  /** The next folder that begins with the letter, after the marked one and around. */
  private jumpTo(letter: string): void {
    const folders = this.folders();
    const wanted = searchable(letter);
    for (let i = 1; i <= folders.length; i++) {
      const at = (this.active() + i + folders.length) % folders.length;
      if (!searchable(folders[at].name).startsWith(wanted)) continue;
      this.mark(at);
      return;
    }
  }
}

function optionId(index: number): string {
  return `pc-pick-${index}`;
}
