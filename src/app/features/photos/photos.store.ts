import {
  computed,
  effect,
  inject,
  Injectable,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { describeFsError, FsError, toFsError } from '../../core/errors/fs-error';
import { FolderNode } from '../../core/library/library.models';
import { PhotosApi } from '../../core/photos/photos-api';
import {
  MetaEvent,
  OpenedFolder,
  PhotoEntry,
  PhotoMeta,
  ScanEvent,
  ScanStats,
} from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import {
  applyTagsPatch,
  ColorLabel,
  EMPTY_TAGS,
  emptyItemState,
  ItemState,
  PhotoTags,
  PhotoTagsPatch,
  Rating,
} from '../../core/sidecar/sidecar.models';
import { NoticeService } from '../../shared/notices';
import { StackInfo, stackVariants } from '../grid/variant-stack';
import { FolderCache } from '../library/folder-cache';
import {
  filterPhotos,
  FormatFilter,
  hasWords,
  isTagFilterActive,
  RatingFilter,
  RejectedFilter,
  searchable,
  searchWords,
  TagFilter,
} from './photo-filter';
import { buildRepresentatives, comparator, mergeSorted, sortPhotos } from './photo-order';
import { PortraitQualityStore } from './portrait-quality.store';

/** What a tile of the grid stands for: a photo, or a folder to go into (E10). */
export type GridItem = PhotoEntry | FolderNode;

export function isPhoto(item: GridItem | null | undefined): item is PhotoEntry {
  return !!item && 'id' in item;
}

/** Id of a photo or path of a folder: the cursor (A30). */
export function keyOfItem(item: GridItem): string {
  return isPhoto(item) ? item.id : item.path;
}

export type ScanPhase =
  /** Nothing opened yet. */
  | 'idle'
  /** The folder is asked for; nothing is known of it. */
  | 'opening'
  | 'scanning'
  | 'done'
  | 'failed';

export interface OpenOptions {
  /** The item that gets the cursor as soon as it is there. */
  cursor?: string | null;
  /** The same folder again: what is shown stays until the new list is complete. */
  keep?: boolean;
}

/** Photos that arrive during a scan are shown at most this often (ms). */
const FLUSH_MS = 60;
/** Sorting by date taken again while the dates are being read (ms). */
const RESORT_MS = 2000;
const EMPTY_STACKS: ReadonlyMap<string, StackInfo> = new Map();

/** Where `key` is; looks next to `hint` first (moving by one is the usual case). */
export function indexOfKey(items: readonly GridItem[], key: string | null, hint = 0): number {
  if (key === null) return -1;
  for (const i of [hint, hint + 1, hint - 1]) {
    if (i >= 0 && i < items.length && keyOfItem(items[i]) === key) return i;
  }
  return items.findIndex((item) => keyOfItem(item) === key);
}

/**
 * The photos of the opened folder (root store): the stream of the scan, search, format filter,
 * order and the cursor that grid and large view share (A30). `LibraryStore` decides which folder.
 */
@Injectable({ providedIn: 'root' })
export class PhotosStore {
  private readonly api = inject(PhotosApi);
  private readonly sidecar = inject(SidecarApi);
  private readonly notices = inject(NoticeService);
  private readonly settings = inject(SettingsStore);
  private readonly folderCache = inject(FolderCache);
  private readonly quality = inject(PortraitQualityStore);

  readonly opened = signal<OpenedFolder | null>(null);
  readonly phase = signal<ScanPhase>('idle');
  /** Why the folder could not be read; photos known from before may still be shown. */
  readonly error = signal<FsError | null>(null);
  readonly progress = signal<{ photos: number; dirs: number } | null>(null);
  readonly stats = signal<ScanStats | null>(null);
  /** Metadata being read for the sorting (E3) or the justified rows (A44). */
  readonly metaProgress = signal<{ done: number; total: number } | null>(null);

  /** Search text, format and tag filters; all last until another folder is opened. */
  readonly query = signal('');
  readonly format = signal<FormatFilter>('all');
  readonly minRating = signal<RatingFilter>(null);
  readonly colors = signal<ReadonlySet<ColorLabel>>(new Set());
  readonly rejectedFilter = signal<RejectedFilter>('all');
  /** Client proofing favorites loaded from `<config>/proofing/*.json` (`A88`). */
  readonly proofingFavorites = signal<ReadonlySet<string>>(new Set());
  readonly proofingFavoritesOnly = signal(false);
  /** `sourceId`s whose variant stack is temporarily expanded while `grid.stackVariants` is on. */
  readonly expandedStacks = signal<ReadonlySet<string>>(new Set());

  readonly proofingFavoritesInFolderCount = computed(() => {
    const favs = this.proofingFavorites();
    if (favs.size === 0) return 0;
    let count = 0;
    for (const p of this.all()) {
      if (favs.has(p.sourceId) || favs.has(p.id)) count++;
    }
    return count;
  });

  readonly tagFilter = computed<TagFilter>(() => ({
    minRating: this.minRating(),
    colors: this.colors(),
    rejected: this.rejectedFilter(),
  }));
  readonly hasTagFilter = computed(() => isTagFilterActive(this.tagFilter()));
  readonly filtered = computed(
    () =>
      this.query().trim() !== '' ||
      this.format() !== 'all' ||
      this.hasTagFilter() ||
      this.quality.openEyesOnly() ||
      this.proofingFavoritesOnly(),
  );
  readonly filterKey = computed(() => {
    const colors = [...this.colors()].sort().join(',');
    const eyes = this.quality.openEyesOnly() ? '1' : '0';
    const sharp = this.quality.sortBySharpness() ? '1' : '0';
    const pf = this.proofingFavoritesOnly() ? '1' : '0';
    return `${this.format()}|${this.minRating() ?? ''}|${colors}|${this.rejectedFilter()}|${eyes}|${sharp}|${pf}|${this.query().trim()}`;
  });

  readonly sort = computed(() => this.settings.values()['library.sort']);
  readonly sortDesc = computed(() => this.settings.values()['library.sortDesc']);

  /** All photos of the folder, in arrival order; objects keep their identity (A30). */
  private readonly all = signal<readonly PhotoEntry[]>([]);
  private byId = new Map<string, PhotoEntry>();
  private hasVariants = false;
  private readonly sorted = signal<readonly PhotoEntry[]>([]);
  private meta = new Map<string, PhotoMeta>();
  private readonly metaVersion = signal(0);
  /** Changes when more is known of the photos ({@link metaOf}). */
  readonly metaRead = this.metaVersion.asReadonly();
  /** Per-photo tag and edit state, beside `PhotoEntry` to keep object identity (A30). */
  private states = new Map<string, ItemState>();
  private readonly stateVersion = signal(0);
  /** Changes when tag or edit states change ({@link stateOf}, {@link tagsOf}). */
  readonly statesRead = this.stateVersion.asReadonly();
  private readonly _editedVersion = signal(0);
  /** Changes only when a photo's `editHash` changes via scan states or {@link applyEditState}. */
  readonly editedVersion = this._editedVersion.asReadonly();
  /** Dates to sort by, shapes for the justified rows (A44). */
  private readonly metaWanted = computed(
    () => this.sort() === 'taken' || this.settings.values()['grid.justified'],
  );

  readonly total = computed(() => this.all().length);
  /** Filtered photos before optional variant stacking. */
  private readonly filteredPhotos = computed(() => {
    const tagFilter = this.tagFilter();
    const sort = this.sort();
    const desc = this.sortDesc();
    const openEyesOnly = this.quality.openEyesOnly();
    const sortBySharpness = this.quality.sortBySharpness();
    const proofingOnly = this.proofingFavoritesOnly();
    const proofingFavs = proofingOnly ? this.proofingFavorites() : null;
    if (isTagFilterActive(tagFilter) || sort === 'rating') this.stateVersion();
    if (openEyesOnly || sortBySharpness) this.quality.reportsRead();
    let hits = filterPhotos(
      this.sorted(),
      searchWords(this.query()),
      this.format(),
      tagFilter,
      (id) => this.states.get(id)?.tags ?? EMPTY_TAGS,
    );
    if (proofingFavs) {
      hits = hits.filter((p) => proofingFavs.has(p.sourceId) || proofingFavs.has(p.id));
    }
    if (openEyesOnly) {
      hits = hits.filter((p) => {
        const rep = this.quality.reportOf(p.id);
        return !rep || !rep.anyClosed;
      });
    }
    if (sortBySharpness) {
      hits = [...hits].sort((a, b) => {
        const ra = this.quality.reportOf(a.id);
        const rb = this.quality.reportOf(b.id);
        const sa = ra && ra.faceCount > 0 && !ra.anyClosed ? ra.bestSharpness : -1;
        const sb = rb && rb.faceCount > 0 && !rb.anyClosed ? rb.bestSharpness : -1;
        return sb - sa;
      });
    } else if (this.filtered() && sort === 'rating' && this.hasVariants) {
      // When filtering removes a base original while sorting by rating, matching variants sort by their own rating.
      return sortPhotos(
        hits,
        'rating',
        desc,
        (id) => this.meta.get(id),
        (id) => this.states.get(id)?.tags.rating ?? 0,
      );
    }
    return hits;
  });
  private readonly stacked = computed(() => {
    const list = this.filteredPhotos();
    if (!this.settings.values()['grid.stackVariants']) {
      return { photos: list, stacks: EMPTY_STACKS, bySource: EMPTY_STACKS };
    }
    return stackVariants(list, this.expandedStacks());
  });
  /** The photos the grid and the large view show, in order. */
  readonly visible = computed(() => this.stacked().photos);
  /** The folders in this folder, as tiles in front of the photos (E10). */
  readonly folders = computed<readonly FolderNode[]>(() => {
    const opened = this.opened();
    if (!opened || opened.recursive || !this.settings.values()['grid.folders']) return [];
    if (this.format() !== 'all' || this.hasTagFilter()) return [];
    const listing = this.folderCache.listing(opened.folder.path);
    const words = searchWords(this.query());
    return (listing?.folders ?? []).filter((f) => hasWords(searchable(f.name), words));
  });
  readonly items = computed<readonly GridItem[]>(() => {
    const folders = this.folders();
    return folders.length ? [...folders, ...this.visible()] : this.visible();
  });

  /** What the person chose; `null` = nothing yet, the first item has the cursor. */
  private readonly chosen = signal<string | null>(null);
  /** The key of the item with the cursor; `null` = the grid is empty. */
  readonly cursor = linkedSignal<
    { items: readonly GridItem[]; chosen: string | null; filter: string },
    string | null
  >({
    source: () => ({
      items: this.items(),
      chosen: this.chosen(),
      filter: this.filterKey(),
    }),
    computation: ({ items, chosen, filter }, before) => {
      if (items.length === 0) return null;
      if (chosen === null) return keyOfItem(items[0]);
      if (indexOfKey(items, chosen) >= 0) return chosen;
      // filtered out: the first hit; gone from the folder: what took its place
      if (!before || before.source.filter !== filter) return keyOfItem(items[0]);
      if (before.value !== null && indexOfKey(items, before.value) >= 0) return before.value;
      const at = indexOfKey(before.source.items, before.value);
      return keyOfItem(items[Math.min(Math.max(at, 0), items.length - 1)]);
    },
  }).asReadonly();

  /** The cursor is where the person put it – then the grid keeps it in view. */
  readonly cursorChosen = computed(() => {
    const chosen = this.chosen();
    return chosen !== null && chosen === this.cursor();
  });

  private lastIndex = 0;
  /** Where the cursor is in `items`, `-1` = nowhere. */
  readonly cursorIndex = computed(() => {
    const i = indexOfKey(this.items(), this.cursor(), this.lastIndex);
    if (i >= 0) this.lastIndex = i;
    return i;
  });
  readonly current = computed<GridItem | null>(() => this.items()[this.cursorIndex()] ?? null);
  /** The photo with the cursor; `null` on a folder tile. */
  readonly currentPhoto = computed(() => {
    const item = this.current();
    return isPhoto(item) ? item : null;
  });
  /** Its place among the photos (folder tiles do not count), `-1` = no photo. */
  readonly photoIndex = computed(() =>
    this.currentPhoto() ? this.cursorIndex() - this.folders().length : -1,
  );
  /** The photo that had the cursor last – where the large view starts from a folder tile. */
  private readonly lastPhoto = linkedSignal<PhotoEntry | null, string | null>({
    source: () => this.currentPhoto(),
    computation: (photo, before) => photo?.id ?? before?.value ?? null,
  });

  private listening: AbortController | null = null;
  private metaListening: AbortController | null = null;
  private request: { path: string; recursive: boolean } | null = null;
  /** Photos of a list that is not complete yet and replaces the shown one then. */
  private incoming: PhotoEntry[] | null = null;
  private incomingStates: Map<string, ItemState> | null = null;
  private pending: PhotoEntry[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private sortedMetaAt = 0;
  /** The scan whose images the backend no longer knew, asked again once (A14). */
  private renewed: string | null = null;
  /** Serialises backend tag writes and tracks optimistic updates for rollback. */
  private tagChain: Promise<void> = Promise.resolve();
  private tagEpoch = 0;
  private readonly pendingTagOps = new Map<string, number>();
  private readonly rollbackStates = new Map<string, ItemState | undefined>();

  constructor() {
    // another order: sort everything again; `all` itself is followed by the events
    effect(() => {
      const sort = this.sort();
      this.sortDesc();
      if (sort === 'taken') this.metaVersion();
      if (sort === 'rating') this.stateVersion();
      untracked(() => this.resort());
    });
    // the metadata of all photos are read when somebody needs them, once the list is complete (E3)
    effect(() => {
      const wanted = this.metaWanted();
      const complete = this.phase() === 'done';
      const scanId = this.opened()?.scanId;
      untracked(() => {
        if (wanted && complete && scanId) void this.readMetadata(scanId);
        else if (!wanted) this.stopMetadata();
      });
    });
  }

  /** What is known of a photo without asking (read for the whole folder). Reactive. */
  metaOf(id: string): PhotoMeta | undefined {
    this.metaVersion();
    const direct = this.meta.get(id);
    if (direct) return direct;
    const entry = this.byId.get(id);
    return entry && entry.variant !== null ? this.meta.get(entry.sourceId) : undefined;
  }

  /** Looks up a photo or variant entry by id; reactive. */
  photoById(id: string): PhotoEntry | undefined {
    this.all();
    return this.byId.get(id);
  }

  /** Tag and edit state of a photo; reactive. */
  stateOf(id: string): ItemState {
    this.stateVersion();
    return this.states.get(id) ?? emptyItemState(id);
  }

  /** Tags of a photo; reactive. */
  tagsOf(id: string): PhotoTags {
    return this.stateOf(id).tags;
  }

  /** Current human-readable label of a variant without replacing the `PhotoEntry` object (A30). */
  variantLabelOf(photo: PhotoEntry): string | undefined {
    this.stateVersion();
    return this.states.has(photo.id) ? this.states.get(photo.id)!.variantLabel : photo.variantLabel;
  }

  /** Current edit hash of a photo without replacing the `PhotoEntry` object (A30). Reactive. */
  editHashOf(id: string): string | null {
    this._editedVersion();
    return this.rawEditHashOf(id);
  }

  /**
   * Pushes an updated `editHash` and active `opCount` immediately (e.g. from the editor) without
   * mutating or replacing `PhotoEntry` objects (A30).
   */
  applyEditState(id: string, editHash: string | null, opCount: number): void {
    const nextHash = normalizeEditHash(editHash);
    const prevHash = this.rawEditHashOf(id);
    const current = this.baseState(id);
    const hadState = this.states.has(id);
    const next: ItemState = {
      id: current.id,
      tags: current.tags,
      opCount,
      ...(nextHash !== null ? { editHash: nextHash } : {}),
      ...(current.variantLabel !== undefined ? { variantLabel: current.variantLabel } : {}),
    };
    this.states.set(id, next);
    if (this.rollbackStates.has(id)) {
      const saved = this.rollbackStates.get(id) ?? emptyItemState(id);
      this.rollbackStates.set(id, {
        id: saved.id,
        tags: saved.tags,
        opCount,
        ...(nextHash !== null ? { editHash: nextHash } : {}),
        ...(saved.variantLabel !== undefined ? { variantLabel: saved.variantLabel } : {}),
      });
    }
    if (!hadState || prevHash !== nextHash || current.opCount !== opCount) {
      this.stateVersion.update((v) => v + 1);
    }
    if (prevHash !== nextHash) this._editedVersion.update((v) => v + 1);
  }

  /** Merges updated `ItemState`s (e.g. from `batch_apply_ops`) without replacing `PhotoEntry`s (A30). */
  applyItemStates(items: readonly ItemState[]): void {
    if (items.length === 0) return;
    let editedChanged = false;
    for (const item of items) {
      const prevHash = this.rawEditHashOf(item.id);
      const nextHash = normalizeEditHash(item.editHash ?? null);
      this.states.set(item.id, item);
      if (prevHash !== nextHash) editedChanged = true;
    }
    this.stateVersion.update((v) => v + 1);
    if (editedChanged) this._editedVersion.update((v) => v + 1);
  }

  /** Stack badge info for a lead tile when `grid.stackVariants` is active; reactive. */
  stackOf(photoId: string): StackInfo | undefined {
    return this.stacked().stacks.get(photoId);
  }

  /** Stack info for any tile belonging to `sourceId` when `grid.stackVariants` is active; reactive. */
  stackForSource(sourceId: string): StackInfo | undefined {
    return this.stacked().bySource.get(sourceId);
  }

  /** Expands or collapses a single photo's variant stack in the grid (E25). */
  toggleStack(sourceId: string): void {
    this.expandedStacks.update((current) => {
      const next = new Set(current);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  }

  /** Ensures `sourceId`'s variant stack is expanded. */
  expandStack(sourceId: string): void {
    if (this.expandedStacks().has(sourceId)) return;
    this.expandedStacks.update((current) => {
      const next = new Set(current);
      next.add(sourceId);
      return next;
    });
  }

  /** Creates a new development variant without rescanning the folder (E24, E25). */
  async createVariant(
    sourcePhotoId: string,
    fromPhotoId?: string | null,
    label?: string | null,
  ): Promise<PhotoEntry | null> {
    const scanId = this.opened()?.scanId;
    if (!scanId) return null;
    try {
      const created = await this.sidecar.createVariant(
        scanId,
        sourcePhotoId,
        fromPhotoId ?? null,
        label ?? null,
      );
      if (this.opened()?.scanId !== scanId) return null;
      this.states.set(created.entry.id, created.state);
      this.stateVersion.update((v) => v + 1);
      this.setAll([...this.all(), created.entry]);
      this.resort();
      if (this.settings.get('grid.stackVariants')) this.expandStack(created.entry.sourceId);
      this.chosen.set(created.entry.id);
      this.notices.show(SIDECAR_TEXTS.variantCreated(created.entry.variant ?? ''));
      return created.entry;
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
      return null;
    }
  }

  /** Renames a variant in place without replacing its `PhotoEntry` object identity (A30). */
  async renameVariant(photoId: string, label: string | null): Promise<boolean> {
    const scanId = this.opened()?.scanId;
    if (!scanId) return false;
    const clean = label?.trim() ? label.trim() : null;
    try {
      const updated = await this.sidecar.renameVariant(scanId, photoId, clean);
      if (this.opened()?.scanId !== scanId) return false;
      this.states.set(photoId, updated);
      this.stateVersion.update((v) => v + 1);
      this.notices.show(SIDECAR_TEXTS.variantRenamed);
      return true;
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
      return false;
    }
  }

  /** Deletes a development variant sidecar (never a base original) and moves cursor cleanly. */
  async deleteVariant(photoId: string): Promise<boolean> {
    const scanId = this.opened()?.scanId;
    const entry = this.byId.get(photoId);
    if (!scanId || !entry || entry.variant === null) return false;
    try {
      await this.sidecar.deleteVariant(scanId, photoId);
      if (this.opened()?.scanId !== scanId) return false;
      let nextCursor: string | null = null;
      if (this.cursor() === photoId) {
        const siblings = this.visible().filter((p) => p.sourceId === entry.sourceId);
        const at = siblings.findIndex((p) => p.id === photoId);
        const fallback = siblings[at - 1] ?? siblings[at + 1] ?? null;
        nextCursor = fallback?.id ?? null;
      }
      this.meta.delete(photoId);
      this.states.delete(photoId);
      this.pendingTagOps.delete(photoId);
      this.rollbackStates.delete(photoId);
      this.setAll(this.all().filter((p) => p.id !== photoId));
      this.sorted.set(this.sorted().filter((p) => p.id !== photoId));
      this.stateVersion.update((v) => v + 1);
      if (nextCursor !== null) this.chosen.set(nextCursor);
      this.notices.show(SIDECAR_TEXTS.variantDeleted);
      return true;
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
      return false;
    }
  }

  /** Toggles one colour in the active colour filter (multi-select). */
  toggleColorFilter(color: ColorLabel): void {
    this.colors.update((current) => {
      const next = new Set(current);
      if (next.has(color)) next.delete(color);
      else next.add(color);
      return next;
    });
  }

  /**
   * Optimistically updates tags in memory (<16 ms) and writes serially via `SidecarApi`.
   * Rolls back to the last committed state and shows an error notice if the backend fails.
   */
  setTags(photoIds: readonly string[], patch: PhotoTagsPatch): Promise<void> {
    const scanId = this.opened()?.scanId;
    const ids = [...new Set(photoIds)];
    if (!scanId || ids.length === 0) return Promise.resolve();
    for (const id of ids) {
      if (!this.rollbackStates.has(id)) this.rollbackStates.set(id, this.states.get(id));
      this.pendingTagOps.set(id, (this.pendingTagOps.get(id) ?? 0) + 1);
      const current = this.baseState(id);
      this.states.set(id, { ...current, tags: applyTagsPatch(current.tags, patch) });
    }
    this.stateVersion.update((v) => v + 1);

    const epoch = this.tagEpoch;
    const run = async () => {
      try {
        const updated = await this.sidecar.setTags(scanId, ids, patch);
        if (this.tagEpoch !== epoch) return;
        const returned = new Map(updated.map((item) => [item.id, item]));
        let changed = false;
        let editChanged = false;
        for (const id of ids) {
          const item = returned.get(id);
          if (item) this.rollbackStates.set(id, item);
          const remaining = (this.pendingTagOps.get(id) ?? 1) - 1;
          if (remaining <= 0) {
            this.pendingTagOps.delete(id);
            this.rollbackStates.delete(id);
            if (item) {
              if (this.rawEditHashOf(id) !== normalizeEditHash(item.editHash)) editChanged = true;
              this.states.set(id, item);
              changed = true;
            }
          } else {
            this.pendingTagOps.set(id, remaining);
          }
        }
        if (changed) this.stateVersion.update((v) => v + 1);
        if (editChanged) this._editedVersion.update((v) => v + 1);
      } catch (e) {
        if (this.tagEpoch !== epoch) return;
        let rolledBack = false;
        let editChanged = false;
        for (const id of ids) {
          const remaining = (this.pendingTagOps.get(id) ?? 1) - 1;
          if (remaining <= 0) {
            this.pendingTagOps.delete(id);
            const prevHash = this.rawEditHashOf(id);
            const saved = this.rollbackStates.get(id);
            this.rollbackStates.delete(id);
            if (saved) this.states.set(id, saved);
            else this.states.delete(id);
            if (prevHash !== this.rawEditHashOf(id)) editChanged = true;
            rolledBack = true;
          } else {
            this.pendingTagOps.set(id, remaining);
          }
        }
        if (rolledBack) this.stateVersion.update((v) => v + 1);
        if (editChanged) this._editedVersion.update((v) => v + 1);
        this.notices.show(describeFsError(toFsError(e)), 'error');
      }
    };
    const done = this.tagChain.then(run, run);
    this.tagChain = done;
    return done;
  }

  setRating(photoIds: readonly string[], rating: Rating): Promise<void> {
    return this.setTags(photoIds, { rating });
  }

  /** Toggles a colour label: clears it if every targeted photo already has it, else sets it. */
  toggleColor(photoIds: readonly string[], color: ColorLabel): Promise<void> {
    const allHave =
      photoIds.length > 0 && photoIds.every((id) => this.states.get(id)?.tags.color === color);
    return this.setTags(photoIds, { color: allHave ? null : color });
  }

  /** Toggles rejected: clears it if every targeted photo is already rejected, else sets it. */
  toggleRejected(photoIds: readonly string[]): Promise<void> {
    const allRejected =
      photoIds.length > 0 && photoIds.every((id) => this.states.get(id)?.tags.rejected === true);
    return this.setTags(photoIds, { rejected: !allRejected });
  }

  /** Opens a folder; resolves when the backend answered, the photos follow. */
  async open(path: string, recursive: boolean, options: OpenOptions = {}): Promise<void> {
    this.listening?.abort();
    this.stopMetadata();
    const listening = (this.listening = new AbortController());
    this.request = { path, recursive };
    const keep = options.keep === true && this.opened() !== null;
    this.reset(keep);
    if (options.cursor !== undefined) this.chosen.set(options.cursor);
    if (!recursive) void this.folderCache.load(path, keep);
    // on the desktop events may come before the answer; without its scan id they mean nothing
    let early: ScanEvent[] | null = [];
    try {
      const opened = await this.api.open(
        path,
        recursive,
        (e) => {
          if (listening.signal.aborted) return;
          if (early) early.push(e);
          else this.take(e);
        },
        listening.signal,
      );
      if (listening.signal.aborted) return;
      this.opened.set(opened);
      this.phase.set('scanning');
      void this.refreshProofingPicks();
      const waiting = early;
      early = null;
      for (const e of waiting) this.take(e);
    } catch (e) {
      if (listening.signal.aborted) return;
      this.fail(toFsError(e));
    }
  }

  /** The same folder again (`Mod+R`, "Try again"). */
  reopen(): Promise<void> {
    const r = this.request;
    return r ? this.open(r.path, r.recursive, { keep: true }) : Promise.resolve();
  }

  /** An image of `scanId` answered 404: the backend forgot the scan – ask once (A14). */
  imagesLost(scanId: string): void {
    if (this.opened()?.scanId !== scanId || this.renewed === scanId || this.phase() !== 'done') {
      return;
    }
    this.renewed = scanId;
    void this.reopen().then(() => (this.renewed = this.opened()?.scanId ?? null));
  }

  setCursor(key: string): void {
    this.chosen.set(key);
  }

  /** Moves among the photos; `false` = there is none in that direction. */
  step(by: number): boolean {
    const photos = this.visible();
    const to = this.photoIndex() + by;
    if (to < 0 || to >= photos.length) return false;
    this.chosen.set(photos[to].id);
    return true;
  }

  /** The photo at `index`, counted from the end when negative. */
  jump(index: number): void {
    const photo = this.visible().at(index);
    if (photo) this.chosen.set(photo.id);
  }

  /** Where the large view starts: the current photo, else the last one, else the first. */
  startPhoto(): PhotoEntry | null {
    const photos = this.visible();
    const last = this.lastPhoto();
    return this.currentPhoto() ?? photos.find((p) => p.id === last) ?? photos[0] ?? null;
  }

  toggleProofingFavoritesOnly(): void {
    this.proofingFavoritesOnly.update((v) => !v);
  }

  /** Reloads incoming client proofing favorites from `<config>/proofing/*.json` (`A88`). */
  async refreshProofingPicks(): Promise<void> {
    try {
      const galleries = await this.sidecar.listProofingPicks();
      const favs = new Set<string>();
      for (const g of galleries) {
        for (const [pid, pick] of Object.entries(g.picks)) {
          if (pick.favorite) favs.add(pid);
        }
      }
      this.proofingFavorites.set(favs);
    } catch {
      // ignore optional proofing picks load failure
    }
  }

  clearFilter(): void {
    // the cursor stays on the hit it is on
    const key = this.cursor();
    if (key !== null) this.chosen.set(key);
    this.query.set('');
    this.format.set('all');
    this.minRating.set(null);
    this.colors.set(new Set());
    this.rejectedFilter.set('all');
    this.proofingFavoritesOnly.set(false);
    this.quality.clearFilters();
  }

  private reset(keep: boolean): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pending = [];
    this.incoming = keep ? [] : null;
    this.incomingStates = keep ? new Map() : null;
    this.error.set(null);
    this.progress.set(null);
    this.phase.set('opening');
    if (keep) return;
    this.stats.set(null);
    this.opened.set(null);
    this.query.set('');
    this.format.set('all');
    this.minRating.set(null);
    this.colors.set(new Set());
    this.rejectedFilter.set('all');
    this.quality.reset();
    this.expandedStacks.set(new Set());
    this.chosen.set(null);
    this.meta = new Map();
    this.metaVersion.update((v) => v + 1);
    this.tagEpoch++;
    this.pendingTagOps.clear();
    this.rollbackStates.clear();
    this.states = new Map();
    this.stateVersion.update((v) => v + 1);
    this.setAll([]);
    this.sorted.set([]);
  }

  private take(e: ScanEvent): void {
    switch (e.kind) {
      case 'cached':
      case 'cachedMore':
        this.add(e.photos);
        if (e.complete) this.settle();
        return;
      case 'started':
        this.phase.set('scanning');
        return;
      case 'batch':
        this.add(e.photos);
        return;
      case 'progress':
        this.progress.set({ photos: e.photos, dirs: e.dirs });
        return;
      case 'diff':
        this.settle();
        this.applyDiff(e.added, e.removed, e.changed);
        return;
      case 'counts':
        this.folderCache.setCounts(e.items);
        return;
      case 'states':
        this.takeStates(e.items);
        return;
      case 'done':
        this.settle();
        this.stats.set(e.stats);
        this.progress.set(null);
        this.phase.set('done');
        return;
      case 'cancelled':
        this.settle();
        this.progress.set(null);
        this.phase.set('done');
        return;
      case 'failed':
        if (e.cacheKept) this.settle();
        this.fail(e.error);
    }
  }

  private fail(error: FsError): void {
    this.flush();
    this.incoming = null;
    this.incomingStates = null;
    this.error.set(error);
    this.progress.set(null);
    this.phase.set('failed');
  }

  private takeStates(items: readonly ItemState[]): void {
    if (this.incomingStates) {
      for (const item of items) this.incomingStates.set(item.id, item);
      return;
    }
    if (items.length === 0) return;
    let editChanged = false;
    for (const item of items) {
      if (this.pendingTagOps.has(item.id)) continue;
      if (this.rawEditHashOf(item.id) !== normalizeEditHash(item.editHash)) editChanged = true;
      this.states.set(item.id, item);
    }
    this.stateVersion.update((v) => v + 1);
    if (editChanged) this._editedVersion.update((v) => v + 1);
  }

  private rawEditHashOf(id: string): string | null {
    if (this.states.has(id)) return normalizeEditHash(this.states.get(id)!.editHash);
    return normalizeEditHash(this.byId.get(id)?.editHash);
  }

  private baseState(id: string): ItemState {
    const existing = this.states.get(id);
    if (existing) return existing;
    const entry = this.byId.get(id);
    return {
      ...emptyItemState(id),
      ...(entry?.editHash ? { editHash: entry.editHash } : {}),
      ...(entry?.variantLabel !== undefined ? { variantLabel: entry.variantLabel } : {}),
    };
  }

  private add(photos: readonly PhotoEntry[]): void {
    const into = this.incoming ?? this.pending;
    for (const p of photos) into.push(p);
    if (this.incoming) return;
    // the first photos at once, the others together
    if (this.all().length === 0) this.flush();
    else this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  /** The list is complete: show what is waiting, or replace the old list with the new one. */
  private settle(): void {
    if (this.incoming === null) {
      this.flush();
      return;
    }
    const next = this.incoming;
    this.incoming = null;
    let editChanged = false;
    if (this.incomingStates !== null) {
      const nextStates = this.incomingStates;
      this.incomingStates = null;
      // keep any optimistic in-flight updates over the freshly scanned states
      for (const id of this.pendingTagOps.keys()) {
        const active = this.states.get(id);
        if (active) nextStates.set(id, active);
      }
      const nextById = new Map(next.map((p) => [p.id, p]));
      const ids = new Set<string>([
        ...this.states.keys(),
        ...nextStates.keys(),
        ...nextById.keys(),
      ]);
      for (const id of ids) {
        const prevHash = this.rawEditHashOf(id);
        const nextHash = nextStates.has(id)
          ? normalizeEditHash(nextStates.get(id)!.editHash)
          : normalizeEditHash(nextById.get(id)?.editHash);
        if (prevHash !== nextHash) {
          editChanged = true;
          break;
        }
      }
      this.states = nextStates;
      this.stateVersion.update((v) => v + 1);
    }
    this.replaceAll(next);
    if (editChanged) this._editedVersion.update((v) => v + 1);
  }

  private flush(): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const added = this.pending;
    if (added.length === 0) return;
    this.pending = [];
    this.setAll([...this.all(), ...added]);
    this.sorted.set(mergeSorted(this.sorted(), added, this.compare()));
  }

  /** Photos that did not change stay the same objects: their tiles are not drawn again. */
  private replaceAll(next: readonly PhotoEntry[]): void {
    const old = new Map(this.all().map((p) => [p.id, p]));
    this.setAll(
      next.map((p) => {
        const known = old.get(p.id);
        return known && same(known, p) ? known : p;
      }),
    );
    this.resort();
  }

  private applyDiff(
    added: readonly PhotoEntry[],
    removed: readonly string[],
    changed: readonly PhotoEntry[],
  ): void {
    if (added.length + removed.length + changed.length === 0) return;
    const gone = new Set(removed);
    const other = new Map(changed.map((p) => [p.id, p]));
    for (const id of [...gone, ...other.keys()]) this.meta.delete(id);
    for (const id of gone) this.states.delete(id);
    const rest = this.all()
      .filter((p) => !gone.has(p.id))
      .map((p) => other.get(p.id) ?? p);
    this.setAll([...rest, ...added]);
    this.resort();
  }

  private setAll(next: readonly PhotoEntry[]): void {
    this.all.set(next);
    const map = new Map<string, PhotoEntry>();
    let variants = false;
    for (const p of next) {
      map.set(p.id, p);
      if (p.variant !== null) variants = true;
    }
    this.byId = map;
    this.hasVariants = variants;
  }

  private compare() {
    const reps = this.hasVariants ? buildRepresentatives(this.all()) : undefined;
    return comparator(
      this.sort(),
      this.sortDesc(),
      (id) => this.meta.get(id),
      (id) => this.states.get(id)?.tags.rating ?? 0,
      reps ? (sid) => reps.get(sid) : undefined,
    );
  }

  private resort(): void {
    this.flush();
    this.sorted.set([...this.all()].sort(this.compare()));
  }

  private async readMetadata(scanId: string): Promise<void> {
    this.stopMetadata();
    const listening = (this.metaListening = new AbortController());
    try {
      await this.api.readMetadata(
        scanId,
        (e) => {
          if (!listening.signal.aborted) this.takeMeta(e);
        },
        listening.signal,
      );
    } catch {
      // the order by date modified stays
      if (!listening.signal.aborted) this.metaProgress.set(null);
    }
  }

  private takeMeta(e: MetaEvent): void {
    if (e.kind === 'progress') {
      this.metaProgress.set({ done: e.done, total: e.total });
      return;
    }
    if (e.kind === 'items') {
      for (const { id, meta } of e.items) this.meta.set(id, meta);
      if (Date.now() - this.sortedMetaAt < RESORT_MS) return;
    } else {
      this.metaProgress.set(null);
    }
    this.sortedMetaAt = Date.now();
    this.metaVersion.update((v) => v + 1);
  }

  private stopMetadata(): void {
    this.metaListening?.abort();
    this.metaListening = null;
    this.metaProgress.set(null);
  }
}

function normalizeEditHash(hash: string | null | undefined): string | null {
  return hash ? hash : null;
}

function same(a: PhotoEntry, b: PhotoEntry): boolean {
  return (
    a.sourceId === b.sourceId &&
    a.variant === b.variant &&
    a.variantLabel === b.variantLabel &&
    a.editHash === b.editHash &&
    a.name === b.name &&
    a.rel === b.rel &&
    a.size === b.size &&
    a.modifiedMs === b.modifiedMs
  );
}
