import { computed, inject, Injectable, linkedSignal } from '@angular/core';
import { PhotosStore } from './photos.store';

const EMPTY_SET: ReadonlySet<string> = new Set();

interface SelectionScope {
  readonly folder: string | null;
  readonly recursive: boolean;
  readonly ids: ReadonlySet<string>;
}

/**
 * Multi-select state for photos and variants in the grid (E26).
 *
 * - Holds ONLY photo/variant IDs, never folder tile paths.
 * - Automatically clears on folder change and prunes IDs that leave `PhotosStore.visible()`.
 * - Batch operations (tagging, future batch develop/export) target `effectiveTargetIds()`.
 */
@Injectable({ providedIn: 'root' })
export class SelectionStore {
  private readonly photos = inject(PhotosStore);

  private readonly scope = computed<SelectionScope>(() => {
    const opened = this.photos.opened();
    return {
      folder: opened?.folder.path ?? null,
      recursive: opened?.recursive ?? false,
      ids: new Set(this.photos.visible().map((p) => p.id)),
    };
  });

  private readonly selected = linkedSignal<SelectionScope, ReadonlySet<string>>({
    source: this.scope,
    computation: (now, before) => {
      if (
        !before ||
        before.source.folder !== now.folder ||
        before.source.recursive !== now.recursive
      ) {
        return EMPTY_SET;
      }
      const prev = before.value;
      if (prev.size === 0) return EMPTY_SET;
      let kept = 0;
      for (const id of prev) if (now.ids.has(id)) kept++;
      if (kept === prev.size) return prev;
      if (kept === 0) return EMPTY_SET;
      const next = new Set<string>();
      for (const id of prev) if (now.ids.has(id)) next.add(id);
      return next;
    },
  });

  private readonly anchor = linkedSignal<SelectionScope, string | null>({
    source: this.scope,
    computation: (now, before) => {
      if (
        !before ||
        before.source.folder !== now.folder ||
        before.source.recursive !== now.recursive
      ) {
        return null;
      }
      const prev = before.value;
      return prev !== null && now.ids.has(prev) ? prev : null;
    },
  });

  readonly selectedIds = this.selected.asReadonly();
  readonly anchorId = this.anchor.asReadonly();
  readonly count = computed(() => this.selected().size);
  readonly hasSelection = computed(() => this.selected().size > 0);

  isSelected(id: string): boolean {
    return this.selected().has(id);
  }

  /** Plain click on a photo: clears multi-selection and remembers the anchor for Shift+Click. */
  selectOnly(id: string | null): void {
    if (this.selected().size > 0) this.selected.set(EMPTY_SET);
    this.anchor.set(id);
  }

  /** Mod+Click / Mod+Space: toggles one photo in the multi-selection. */
  toggle(id: string): void {
    const next = new Set(this.selected());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.selected.set(next.size === 0 ? EMPTY_SET : next);
    this.anchor.set(id);
  }

  /**
   * Shift+Click / Shift+Arrow: selects all visible photos between `anchorId` (or `fallbackAnchorId`)
   * and `targetId`, inclusive.
   */
  selectRange(
    visiblePhotoIds: readonly string[],
    targetId: string,
    fallbackAnchorId: string | null = null,
  ): void {
    const targetIdx = visiblePhotoIds.indexOf(targetId);
    if (targetIdx < 0) return;
    const anchor = this.anchor() ?? fallbackAnchorId;
    const anchorIdx = anchor !== null ? visiblePhotoIds.indexOf(anchor) : -1;
    if (anchorIdx < 0) {
      this.selected.set(new Set([targetId]));
      this.anchor.set(targetId);
      return;
    }
    const from = Math.min(anchorIdx, targetIdx);
    const to = Math.max(anchorIdx, targetIdx);
    this.selected.set(new Set(visiblePhotoIds.slice(from, to + 1)));
    if (this.anchor() === null) this.anchor.set(anchor);
  }

  /** Mod+A: selects all currently visible photos (never folders). */
  selectAll(visiblePhotoIds: readonly string[]): void {
    if (visiblePhotoIds.length === 0) {
      this.clear();
      return;
    }
    this.selected.set(new Set(visiblePhotoIds));
    if (this.anchor() === null) this.anchor.set(visiblePhotoIds[0]);
  }

  /** Mod+D / Esc: clears the multi-selection. */
  clear(): void {
    if (this.selected().size > 0) this.selected.set(EMPTY_SET);
    this.anchor.set(null);
  }

  /** Explicitly restricts the selection to `visiblePhotoIds`. */
  prune(visiblePhotoIds: readonly string[]): void {
    const allowed = new Set(visiblePhotoIds);
    const current = this.selected();
    if (current.size > 0) {
      const next = new Set<string>();
      for (const id of current) if (allowed.has(id)) next.add(id);
      if (next.size !== current.size) {
        this.selected.set(next.size === 0 ? EMPTY_SET : next);
      }
    }
    const a = this.anchor();
    if (a !== null && !allowed.has(a)) this.anchor.set(null);
  }

  /** IDs a batch action applies to: the selection if non-empty, else the cursor photo. */
  effectiveTargetIds(currentPhotoId: string | null): string[] {
    const sel = this.selected();
    if (sel.size > 0) return [...sel];
    return currentPhotoId ? [currentPhotoId] : [];
  }
}
