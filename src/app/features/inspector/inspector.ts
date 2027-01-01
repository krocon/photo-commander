import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  untracked,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { describeFsError, FsError } from '../../core/errors/fs-error';
import { ImagesApi } from '../../core/photos/images-api';
import { PhotoEntry, PhotoInfo } from '../../core/photos/photos.models';
import { COLOR_LABELS, ColorLabel, EMPTY_TAGS, Rating } from '../../core/sidecar/sidecar.models';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { Icon, IconName } from '../../shared/icon';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { ActionButton } from '../../shared/action-button';
import { LayoutStore } from '../shell/layout.store';
import { ViewerStore } from '../viewer/viewer.store';
import { Histogram } from './histogram';
import { exposureLine, infoRows } from './info-rows';
import { INSPECTOR_TEXTS } from './inspector-texts';
import { PhotoInfoStore } from './photo-info.store';

const ACTIONS: readonly { id: string; icon: IconName }[] = [
  { id: 'photo.reveal', icon: 'reveal' },
  { id: 'photo.openExternal', icon: 'external' },
  { id: 'photo.download', icon: 'download' },
  { id: 'photo.copyPath', icon: 'copy' },
];

/**
 * What is known of the photo with the cursor: histogram, exposure and a list. Docked beside the
 * grid and beside the large view alike (A31).
 */
@Component({
  selector: 'app-inspector',
  imports: [ActionButton, Histogram, Icon],
  templateUrl: './inspector.html',
  styleUrl: './inspector.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { role: 'complementary', '[attr.aria-label]': 't.region' },
})
export class Inspector {
  private readonly photos = inject(PhotosStore);
  private readonly library = inject(LibraryStore);
  private readonly images = inject(ImagesApi);
  private readonly store = inject(PhotoInfoStore);
  private readonly actions = inject(ActionService);
  private readonly layout = inject(LayoutStore);
  private readonly viewer = inject(ViewerStore);
  protected readonly t = INSPECTOR_TEXTS;
  protected readonly st = SIDECAR_TEXTS;
  protected readonly stars = [1, 2, 3, 4, 5] as const;
  protected readonly colorLabels = COLOR_LABELS;
  protected readonly writable = this.library.writable;

  protected readonly photo = this.photos.currentPhoto;
  protected readonly tags = computed(() => {
    const photo = this.photo();
    return photo ? this.photos.tagsOf(photo.id) : EMPTY_TAGS;
  });
  protected readonly src = computed(() => {
    const photo = this.photo();
    const scanId = this.photos.opened()?.scanId;
    return photo && scanId ? this.images.thumbUrl(scanId, photo, 256) : null;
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

  protected rate(n: Exclude<Rating, 0>): void {
    const photo = this.photo();
    if (!photo || !this.writable()) return;
    void this.photos.setRating([photo.id], this.tags().rating === n ? 0 : n);
  }

  protected toggleColor(color: ColorLabel): void {
    const photo = this.photo();
    if (!photo || !this.writable()) return;
    void this.photos.toggleColor([photo.id], color);
  }

  protected toggleRejected(): void {
    const photo = this.photo();
    if (!photo || !this.writable()) return;
    void this.photos.toggleRejected([photo.id]);
  }

  protected close(): void {
    this.actions.run('view.inspector');
    if (!untracked(this.viewer.open)) this.layout.focusGrid();
  }
}
