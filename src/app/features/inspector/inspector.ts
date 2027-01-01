import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { describeFsError, FsError } from '../../core/errors/fs-error';
import { ImagesApi } from '../../core/photos/images-api';
import { PhotoEntry, PhotoInfo } from '../../core/photos/photos.models';
import { DEFAULTS, SCHEMA } from '../../core/settings/settings.models';
import { COLOR_LABELS, ColorLabel, EMPTY_TAGS, Rating } from '../../core/sidecar/sidecar.models';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { ActionButton } from '../../shared/action-button';
import { Icon, IconName } from '../../shared/icon';
import { NoticeService } from '../../shared/notices';
import { ActionChain } from '../editor/action-chain';
import { EditorPanel } from '../editor/editor-panel';
import { EDITOR_TEXTS } from '../editor/editor-texts';
import { DockTab, EditorStore } from '../editor/editor.store';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewerStore } from '../viewer/viewer.store';
import { Histogram } from './histogram';
import { exposureLine, infoRows } from './info-rows';
import { INSPECTOR_TEXTS } from './inspector-texts';
import { PhotoInfoStore } from './photo-info.store';

const WIDTH_KEY = 'layout.inspectorWidth';
const { min: MIN_WIDTH, max: MAX_WIDTH } = SCHEMA[WIDTH_KEY] as { min: number; max: number };
const STEP = 10;
const LARGE_STEP = 50;

const ACTIONS: readonly { id: string; icon: IconName }[] = [
  { id: 'photo.reveal', icon: 'reveal' },
  { id: 'photo.openExternal', icon: 'external' },
  { id: 'photo.download', icon: 'download' },
  { id: 'photo.copyPath', icon: 'copy' },
];

/**
 * Right dock panel (`A31`, `E28`): shows photo info beside the grid, and compact `Info | Edit |
 * Actions` tabs when the large view is open.
 */
@Component({
  selector: 'app-inspector',
  imports: [ActionButton, ActionChain, EditorPanel, Histogram, Icon],
  templateUrl: './inspector.html',
  styleUrl: './inspector.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    role: 'complementary',
    '[attr.aria-label]': 't.region',
    '[style.width.px]': 'width()',
  },
})
export class Inspector {
  private readonly photos = inject(PhotosStore);
  private readonly selection = inject(SelectionStore);
  private readonly notices = inject(NoticeService);
  private readonly library = inject(LibraryStore);
  private readonly images = inject(ImagesApi);
  private readonly store = inject(PhotoInfoStore);
  private readonly actions = inject(ActionService);
  protected readonly layout = inject(LayoutStore);
  protected readonly viewer = inject(ViewerStore);
  protected readonly editor = inject(EditorStore);
  protected readonly t = INSPECTOR_TEXTS;
  protected readonly et = EDITOR_TEXTS;
  protected readonly st = SIDECAR_TEXTS;
  protected readonly stars = [1, 2, 3, 4, 5] as const;
  protected readonly colorLabels = COLOR_LABELS;
  protected readonly writable = this.library.writable;
  protected readonly minWidth = MIN_WIDTH;
  protected readonly maxWidth = MAX_WIDTH;

  private readonly draggedWidth = signal<number | null>(null);
  protected readonly width = computed(() => this.draggedWidth() ?? this.layout.inspectorWidth());
  private drag: { readonly x: number; readonly width: number } | null = null;

  protected readonly photo = this.photos.currentPhoto;
  protected readonly activeTab = computed<DockTab>(() =>
    this.viewer.open() ? this.editor.dockTab() : 'info',
  );
  protected readonly actionsTabLabel = computed(() => {
    const count = this.editor.ops().length;
    return count > 0 ? this.et.tabActionsCount(count) : this.et.tabActions;
  });

  protected readonly variantBanner = computed(() => {
    const photo = this.photo();
    if (!photo || photo.variant === null) return null;
    const label = this.photos.variantLabelOf(photo);
    return {
      badge: this.st.variantBadge(photo.variant),
      summary: [label, this.st.variantBase(photo.name)].filter(Boolean).join(' · '),
    };
  });
  protected readonly tags = computed(() => {
    const photo = this.photo();
    return photo ? this.photos.tagsOf(photo.id) : EMPTY_TAGS;
  });
  protected readonly src = computed(() => {
    const photo = this.photo();
    const scanId = this.photos.opened()?.scanId;
    if (!photo || !scanId) return null;
    this.photos.editedVersion();
    return this.images.thumbUrl(scanId, photo, 256, this.photos.editHashOf(photo.id));
  });

  /** Asked for and not there yet. */
  protected readonly reading = computed(() => !this.store.info() && !this.store.error());
  /** The values of the photo before stay until the new ones are there: the rows do not jump. */
  private readonly info = linkedSignal<
    { photo: PhotoEntry | null; info: PhotoInfo | null; error: FsError | null },
    PhotoInfo | null
  >({
    source: () => ({
      photo: this.photo(),
      info: this.store.info(),
      error: this.store.error(),
    }),
    computation: ({ photo, info, error }, before) =>
      info ?? (photo && !error ? (before?.value ?? null) : null),
  });

  protected readonly exposure = computed(() => exposureLine(this.info()));
  protected readonly rows = computed(() => {
    const photo = this.photo();
    return photo ? infoRows(photo, this.info()) : [];
  });
  protected readonly error = computed(() => {
    const error = this.store.error();
    return error ? describeFsError(error) : '';
  });

  protected readonly buttons = computed(() =>
    ACTIONS.filter(({ id }) => this.actions.available(id)).map(({ id, icon }) => ({
      id,
      icon,
      label: this.actions.def(id)?.label,
    })),
  );

  protected selectTab(tab: DockTab): void {
    this.editor.setDockTab(tab);
  }

  protected rate(n: Exclude<Rating, 0>): void {
    const photo = this.photo();
    if (!photo || !this.writable()) return;
    const ids = this.targetIds(photo);
    const next: Rating =
      ids.length === 1
        ? this.tags().rating === n
          ? 0
          : n
        : ids.every((id) => this.photos.tagsOf(id).rating === n)
          ? 0
          : n;
    void this.photos.setRating(ids, next);
    if (ids.length >= 2) this.notices.show(this.st.batchRated(ids.length, next));
  }

  protected toggleColor(color: ColorLabel): void {
    const photo = this.photo();
    if (!photo || !this.writable()) return;
    const ids = this.targetIds(photo);
    const allHave = ids.every((id) => this.photos.tagsOf(id).color === color);
    void this.photos.toggleColor(ids, color);
    if (ids.length >= 2) {
      this.notices.show(
        allHave
          ? this.st.batchColorCleared(ids.length)
          : this.st.batchColor(ids.length, this.st.colors[color]),
      );
    }
  }

  protected toggleRejected(): void {
    const photo = this.photo();
    if (!photo || !this.writable()) return;
    const ids = this.targetIds(photo);
    const allRejected = ids.every((id) => this.photos.tagsOf(id).rejected);
    void this.photos.toggleRejected(ids);
    if (ids.length >= 2) {
      this.notices.show(
        allRejected ? this.st.batchUnrejected(ids.length) : this.st.batchRejected(ids.length),
      );
    }
  }

  protected renameVariant(): void {
    this.actions.run('photo.renameVariant');
  }

  private targetIds(photo: PhotoEntry): string[] {
    return this.viewer.open() ? [photo.id] : this.selection.effectiveTargetIds(photo.id);
  }

  protected onSplitterKey(e: KeyboardEvent): void {
    const step = e.shiftKey ? LARGE_STEP : STEP;
    // Left edge of right-hand dock: ArrowLeft widens, ArrowRight narrows.
    const to = {
      ArrowLeft: this.width() + step,
      ArrowRight: this.width() - step,
      Home: MIN_WIDTH,
      End: MAX_WIDTH,
    }[e.key];
    if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
    this.layout.setInspectorWidth(to);
    e.preventDefault();
    e.stopPropagation();
  }

  protected onSplitterDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.drag = { x: e.clientX, width: this.width() };
  }

  protected onSplitterMove(e: PointerEvent): void {
    if (!this.drag) return;
    const width = this.drag.width + (this.drag.x - e.clientX);
    this.draggedWidth.set(Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width))));
  }

  protected onSplitterUp(): void {
    const width = this.draggedWidth();
    if (width !== null) this.layout.setInspectorWidth(width);
    this.endSplitterDrag();
  }

  protected endSplitterDrag(): void {
    this.drag = null;
    this.draggedWidth.set(null);
  }

  protected resetWidth(): void {
    this.layout.setInspectorWidth(DEFAULTS[WIDTH_KEY]);
  }

  protected toggleHistogram(): void {
    this.layout.toggleInspectorHistogram();
  }

  protected close(): void {
    if (this.editor.active()) {
      void this.editor.closeEditor(true);
    } else {
      this.actions.run('view.inspector');
    }
    if (!untracked(this.viewer.open)) this.layout.focusGrid();
  }
}
