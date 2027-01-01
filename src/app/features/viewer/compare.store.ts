import { computed, effect, inject, Injectable, signal, untracked } from '@angular/core';
import { PhotoEntry } from '../../core/photos/photos.models';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';

export const MIN_COMPARE_PHOTOS = 2;
export const MAX_COMPARE_PHOTOS = 4;

export interface ComparePan {
  readonly x: number;
  readonly y: number;
}

const ZERO_PAN: ComparePan = { x: 0, y: 0 };

/**
 * Side-by-side comparison state for 2–4 photos (`E48`).
 *
 * Supports synchronized panning & zooming, individual per-face 100 % eye-level alignment,
 * direct rating/rejection on the focused tile, and pruning down to the winning shot.
 */
@Injectable({ providedIn: 'root' })
export class CompareStore {
  private readonly photos = inject(PhotosStore);
  private readonly selection = inject(SelectionStore);

  private readonly ids = signal<readonly string[]>([]);
  readonly photoIds = this.ids.asReadonly();
  readonly open = computed(() => this.ids().length > 0);
  readonly activeIndex = signal(0);

  /** Synchronize pan and zoom gestures across all visible comparison tiles. */
  readonly synced = signal(true);
  /** Zoom tiles to 100 % centered on each photo's detected primary eye (`E48`). */
  readonly eyeZoom = signal(false);
  /** Zoom multiplier (`1` = fit when `eyeZoom` is false; `1` = 100 % when `eyeZoom` is true). */
  readonly zoom = signal(1);
  /** Shared pan offset (CSS px) when `synced` is enabled. */
  readonly sharedPan = signal<ComparePan>(ZERO_PAN);
  /** Independent per-photo pan offsets when `synced` is disabled. */
  private readonly tilePans = signal<ReadonlyMap<string, ComparePan>>(new Map());

  readonly entries = computed<readonly PhotoEntry[]>(() => {
    const out: PhotoEntry[] = [];
    for (const id of this.ids()) {
      const entry = this.photos.photoById(id);
      if (entry) out.push(entry);
    }
    return out;
  });

  readonly activePhotoId = computed<string | null>(() => {
    const list = this.ids();
    if (list.length === 0) return null;
    const idx = Math.min(Math.max(0, this.activeIndex()), list.length - 1);
    return list[idx] ?? null;
  });

  readonly activePhoto = computed<PhotoEntry | null>(() => {
    const id = this.activePhotoId();
    return id ? (this.photos.photoById(id) ?? null) : null;
  });

  constructor() {
    const folderKey = computed(() => {
      const opened = this.photos.opened();
      return opened ? `${opened.folder.path}|${opened.recursive}` : null;
    });
    effect(() => {
      folderKey();
      untracked(() => this.close());
    });
  }

  /** Opens comparison directly with 1–4 photo ids (capped to 4, deduplicated). */
  openWith(photoIds: readonly string[]): boolean {
    const unique: string[] = [];
    for (const id of photoIds) {
      if (!unique.includes(id) && this.photos.photoById(id)) {
        unique.push(id);
        if (unique.length >= MAX_COMPARE_PHOTOS) break;
      }
    }
    if (unique.length === 0) return false;
    this.ids.set(unique);
    this.activeIndex.set(0);
    this.resetView();
    return true;
  }

  /**
   * Resolves 2–4 candidate photos from the current selection (in visible order) or falls back
   * to the current photo plus its immediate neighbour (`012` §2.3).
   */
  resolveCandidates(): { ids: string[]; truncated: boolean } {
    const visible = this.photos.visible();
    const selected = this.selection.selectedIds();
    if (selected.size >= MIN_COMPARE_PHOTOS) {
      const ordered = visible.filter((p) => selected.has(p.id)).map((p) => p.id);
      return {
        ids: ordered.slice(0, MAX_COMPARE_PHOTOS),
        truncated: ordered.length > MAX_COMPARE_PHOTOS,
      };
    }
    if (visible.length < MIN_COMPARE_PHOTOS) {
      return { ids: [], truncated: false };
    }
    const curIdx = this.photos.photoIndex();
    const idx = curIdx >= 0 && curIdx < visible.length ? curIdx : 0;
    const nextIdx = idx + 1 < visible.length ? idx + 1 : idx - 1;
    const first = Math.min(idx, nextIdx);
    const second = Math.max(idx, nextIdx);
    return { ids: [visible[first].id, visible[second].id], truncated: false };
  }

  close(): void {
    if (this.ids().length === 0) return;
    this.ids.set([]);
    this.activeIndex.set(0);
    this.resetView();
  }

  remove(photoId: string): void {
    const next = this.ids().filter((id) => id !== photoId);
    if (next.length === 0) {
      this.close();
      return;
    }
    this.ids.set(next);
    if (this.activeIndex() >= next.length) {
      this.activeIndex.set(next.length - 1);
    }
  }

  focusIndex(index: number): void {
    const len = this.ids().length;
    if (len === 0) return;
    this.activeIndex.set(Math.min(Math.max(0, index), len - 1));
  }

  stepFocus(delta: 1 | -1): void {
    const len = this.ids().length;
    if (len <= 1) return;
    this.activeIndex.update((i) => (i + delta + len) % len);
  }

  toggleSync(): void {
    const next = !this.synced();
    this.synced.set(next);
    if (next) {
      this.tilePans.set(new Map());
    }
  }

  toggleEyeZoom(): void {
    const next = !this.eyeZoom();
    this.eyeZoom.set(next);
    this.zoom.set(1);
    this.sharedPan.set(ZERO_PAN);
    this.tilePans.set(new Map());
  }

  setEyeZoom(on: boolean): void {
    if (this.eyeZoom() === on) return;
    this.toggleEyeZoom();
  }

  zoomBy(factor: number): void {
    const min = this.eyeZoom() ? 0.5 : 1;
    const max = 4;
    const next = Math.min(max, Math.max(min, this.zoom() * factor));
    this.zoom.set(next);
    if (!this.eyeZoom() && next <= 1.001) {
      this.zoom.set(1);
      this.sharedPan.set(ZERO_PAN);
      this.tilePans.set(new Map());
    }
  }

  resetView(): void {
    this.eyeZoom.set(false);
    this.zoom.set(1);
    this.sharedPan.set(ZERO_PAN);
    this.tilePans.set(new Map());
  }

  panOf(photoId: string): ComparePan {
    if (this.synced()) return this.sharedPan();
    return this.tilePans().get(photoId) ?? ZERO_PAN;
  }

  panBy(photoId: string, dx: number, dy: number): void {
    if (this.synced()) {
      this.sharedPan.update((p) => ({ x: p.x + dx, y: p.y + dy }));
      return;
    }
    this.tilePans.update((all) => {
      const prev = all.get(photoId) ?? ZERO_PAN;
      const next = new Map(all);
      next.set(photoId, { x: prev.x + dx, y: prev.y + dy });
      return next;
    });
  }
}
