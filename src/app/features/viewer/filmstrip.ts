import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { ImagesApi } from '../../core/photos/images-api';
import { PhotoEntry } from '../../core/photos/photos.models';
import { TileRetries } from '../grid/tile-retries';
import { PhotosStore } from '../photos/photos.store';
import { filmstripLeft, filmstripWindow, PITCH } from './filmstrip-window';
import { SLOP } from './gestures';
import { VIEWER_TEXTS } from './viewer-texts';

/** Width of a photo in the strip (px); the rest of {@link PITCH} is the gap. */
const CELL = PITCH - 6;

/**
 * The photos before and after the current one, which stands in the middle. One tab stop: the keys
 * of the large view work here too. The wheel and dragging look further along the strip.
 */
@Component({
  selector: 'app-filmstrip',
  template: `
    @for (cell of cells(); track cell.photo.id) {
      <button
        type="button"
        tabindex="-1"
        class="cell"
        [class.current]="cell.current"
        [style.width.px]="width"
        [style.left.px]="cell.left"
        [title]="cell.photo.name"
        [attr.aria-label]="cell.photo.name"
        [attr.aria-current]="cell.current ? 'true' : null"
        (click)="jump(cell.at)"
      >
        <span>{{ cell.photo.ext }}</span>
        @if (cell.src; as src) {
          <img
            #img
            [src]="src"
            alt=""
            draggable="false"
            (load)="img.hidden = false"
            (error)="img.hidden = true; failed(cell.photo)"
          />
        }
      </button>
    }
  `,
  styleUrl: './filmstrip.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    tabindex: '0',
    role: 'group',
    '[attr.aria-label]': 't.filmstrip',
    // a click does not take the keyboard away from the photo
    '(mousedown)': '$event.preventDefault()',
    '(wheel)': 'wheel($event)',
    '(pointerdown)': 'down($event)',
    '(pointermove)': 'move($event)',
    '(pointerup)': 'press = null',
    '(pointercancel)': 'press = null',
  },
})
export class Filmstrip {
  private readonly photos = inject(PhotosStore);
  private readonly images = inject(ImagesApi);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly t = VIEWER_TEXTS;
  protected readonly width = CELL;

  private readonly stripWidth = signal(0);
  /** The photo in the middle; a fraction while somebody looks along the strip. */
  private readonly centre = linkedSignal(() => Math.max(0, this.photos.photoIndex()));
  private readonly retries = new TileRetries();
  private readonly retried = signal(0);
  protected press: { x: number; centre: number; touch: boolean } | null = null;
  private dragged = false;

  protected readonly cells = computed(() => {
    this.retried();
    this.photos.editedVersion();
    const photos = this.photos.visible();
    const scanId = this.photos.opened()?.scanId ?? '';
    const current = this.photos.photoIndex();
    const centre = this.centre();
    const width = this.stripWidth();
    const [from, to] = filmstripWindow(centre, photos.length, width);
    return photos.slice(from, to).map((photo, i) => ({
      photo,
      at: from + i,
      current: from + i === current,
      left: filmstripLeft(from + i, centre, width, CELL),
      src: this.retries.src(
        this.images.thumbUrl(scanId, photo, 256, this.photos.editHashOf(photo.id)),
      ),
    }));
  });

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => this.retries.dispose());
    afterNextRender(() => {
      this.stripWidth.set(this.host.clientWidth);
      const observer = new ResizeObserver(() => this.stripWidth.set(this.host.clientWidth));
      observer.observe(this.host);
      destroyRef.onDestroy(() => observer.disconnect());
    });
  }

  protected jump(at: number): void {
    if (!this.dragged) this.photos.jump(at);
  }

  protected failed(photo: PhotoEntry): void {
    const url = this.images.thumbUrl(
      this.photos.opened()?.scanId ?? '',
      photo,
      256,
      this.photos.editHashOf(photo.id),
    );
    const again = () => this.retried.update((n) => n + 1);
    // for good: only its format is left
    if (!this.retries.failed(url, again)) again();
  }

  protected wheel(e: WheelEvent): void {
    e.preventDefault();
    const by = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    this.look(this.centre() + (by * (e.deltaMode === 1 ? 16 : 1)) / PITCH);
  }

  protected down(e: PointerEvent): void {
    this.dragged = false;
    if (e.button !== 0) return;
    this.press = { x: e.clientX, centre: this.centre(), touch: e.pointerType === 'touch' };
  }

  protected move(e: PointerEvent): void {
    if (!this.press) return;
    const dx = e.clientX - this.press.x;
    if (!this.dragged) {
      if (Math.abs(dx) < (this.press.touch ? SLOP.touch : SLOP.mouse)) return;
      this.dragged = true;
      this.host.setPointerCapture?.(e.pointerId);
    }
    this.look(this.press.centre - dx / PITCH);
  }

  private look(centre: number): void {
    this.centre.set(Math.min(this.photos.visible().length - 1, Math.max(0, centre)));
  }
}
