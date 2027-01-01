import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  untracked,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { bytes } from '../../core/i18n/format';
import { SettingsStore } from '../../core/settings/settings.store';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { Icon } from '../../shared/icon';
import { NoticeService } from '../../shared/notices';
import { GRID_TEXTS } from '../grid/grid-texts';
import { TILE_WIDTH } from '../grid/tile-size';
import { PhotoInfoStore } from '../inspector/photo-info.store';
import { FolderCache } from '../library/folder-cache';
import { isPhoto, PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { SHELL_TEXTS } from './shell-texts';

/** Hits are said when nobody types any more, after the grid said where the cursor is (ms). */
export const SAY_HITS_MS = 700;

/**
 * The bar at the bottom: the item with the cursor, how many photos a search left, what is being
 * read, and the look of the tiles.
 */
@Component({
  selector: 'app-status-bar',
  imports: [Icon],
  templateUrl: './status-bar.html',
  styleUrl: './status-bar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StatusBar {
  private readonly photos = inject(PhotosStore);
  private readonly selection = inject(SelectionStore);
  private readonly folders = inject(FolderCache);
  private readonly info = inject(PhotoInfoStore);
  private readonly settings = inject(SettingsStore);
  private readonly actions = inject(ActionService);
  private readonly notices = inject(NoticeService);
  protected readonly t = SHELL_TEXTS;
  protected readonly tile = TILE_WIDTH;

  protected readonly item = computed(() => {
    const item = this.photos.current();
    if (!item) return '';
    if (!isPhoto(item)) {
      const count = this.folders.count(item);
      return count === null ? item.name : `${item.name} · ${GRID_TEXTS.photos(count)}`;
    }
    const position = this.t.position(this.photos.photoIndex() + 1, this.photos.visible().length);
    const size = this.info.info() ?? this.photos.metaOf(item.id);
    const variantLabel = item.variant !== null ? this.photos.variantLabelOf(item) : undefined;
    const variantTag =
      item.variant !== null
        ? ` (${SIDECAR_TEXTS.variantShort(item.variant)}${variantLabel ? ` · ${variantLabel}` : ''})`
        : '';
    return [
      `${position} ${item.rel}${variantTag}`,
      ...(size?.width && size.height ? [this.t.dimensions(size.width, size.height)] : []),
      bytes(item.size),
    ].join(' · ');
  });

  protected readonly selectionText = computed(() => {
    const n = this.selection.count();
    return n > 0 ? this.t.selected(n, this.photos.visible().length) : '';
  });

  protected readonly hits = computed(() =>
    this.photos.filtered()
      ? GRID_TEXTS.hits(this.photos.visible().length, this.photos.total())
      : '',
  );

  /** What is being read now. */
  protected readonly work = computed(() => {
    const phase = this.photos.phase();
    if (phase === 'opening' || phase === 'scanning') {
      return GRID_TEXTS.scanning(this.photos.progress()?.photos ?? this.photos.total());
    }
    const dates = this.photos.metaProgress();
    return dates ? GRID_TEXTS.dates(dates.done, dates.total) : '';
  });

  protected readonly unreadable = computed(() => {
    const n = this.photos.stats()?.unreadableDirs ?? 0;
    return n > 0 ? GRID_TEXTS.unreadable(n) : '';
  });

  /** Even tiles with the photo fitted or cropped, or justified rows (A44). */
  protected readonly look = computed(() => {
    const s = this.settings.values();
    return s['grid.justified'] ? 'justified' : s['grid.fit'];
  });
  protected readonly tileWidth = computed(() => this.settings.values()['grid.tileWidth']);

  constructor() {
    this.sayEndOfScan();
    this.sayHits();
  }

  /** Two actions for three buttons: each changes from one state to the other. */
  protected setLook(look: 'contain' | 'cover' | 'justified'): void {
    if ((look === 'justified') !== (this.look() === 'justified')) {
      this.actions.run('view.justified');
    }
    if (look !== this.look()) this.actions.run('view.fit');
  }

  protected clearSelection(): void {
    this.selection.clear();
  }

  protected onSlide(e: Event): void {
    this.settings.set('grid.tileWidth', (e.target as HTMLInputElement).valueAsNumber);
  }

  private sayEndOfScan(): void {
    let reading = false;
    effect(() => {
      const phase = this.photos.phase();
      untracked(() => {
        const folder = this.photos.opened()?.folder.name;
        if (reading && phase === 'done' && folder !== undefined) {
          const read = this.t.folderRead(folder, GRID_TEXTS.photos(this.photos.total()));
          this.notices.say([read, this.unreadable()].filter(Boolean).join('. '));
        }
      });
      reading = phase === 'opening' || phase === 'scanning';
    });
  }

  private sayHits(): void {
    let before = untracked(() => this.filter());
    let timer: ReturnType<typeof setTimeout> | undefined;
    effect(() => {
      const filter = this.filter();
      if (filter === before) return;
      before = filter;
      clearTimeout(timer);
      // another folder clears the filter; its photos are said when it is read
      if (untracked(this.photos.phase) === 'opening') return;
      timer = setTimeout(
        () => this.notices.say(this.hits() || GRID_TEXTS.photos(this.photos.total())),
        SAY_HITS_MS,
      );
    });
    inject(DestroyRef).onDestroy(() => clearTimeout(timer));
  }

  private filter(): string {
    return this.photos.filterKey();
  }
}
