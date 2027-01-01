import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ImagesApi } from '../../core/photos/images-api';
import { PhotoEntry } from '../../core/photos/photos.models';
import {
  COLOR_LABELS,
  ColorLabel,
  PhotoQualityReport,
  Rating,
} from '../../core/sidecar/sidecar.models';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { Icon } from '../../shared/icon';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { PortraitQualityStore } from '../photos/portrait-quality.store';
import { CompareStore } from './compare.store';
import { VIEWER_TEXTS } from './viewer-texts';
import { ViewerStore } from './viewer.store';
import { wheelFactor } from './zoom-math';

interface NaturalSize {
  readonly width: number;
  readonly height: number;
}

interface DragState {
  readonly photoId: string;
  readonly pointerId: number;
  lastX: number;
  lastY: number;
}

/**
 * Side-by-side comparison overlay for 2–4 photos (`E48`).
 *
 * Features synchronized panning & zooming, individual per-face 100 % eye-level zoom,
 * live eye-sharpness / blink indicators, direct star & reject culling, and winner selection.
 */
@Component({
  selector: 'app-compare-view',
  imports: [Icon],
  templateUrl: './compare-view.html',
  styleUrl: './compare-view.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    role: 'dialog',
    'aria-modal': 'true',
    '[attr.aria-label]': 't.compareRegion(compare.entries().length)',
    tabindex: '-1',
    '(keydown)': 'onKeyDown($event)',
  },
})
export class CompareView {
  protected readonly compare = inject(CompareStore);
  protected readonly photos = inject(PhotosStore);
  protected readonly quality = inject(PortraitQualityStore);
  protected readonly library = inject(LibraryStore);
  private readonly viewer = inject(ViewerStore);
  private readonly images = inject(ImagesApi);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly t = VIEWER_TEXTS;
  protected readonly st = SIDECAR_TEXTS;
  protected readonly stars = [1, 2, 3, 4, 5] as const;
  protected readonly colorLabels = COLOR_LABELS;
  protected readonly writable = this.library.writable;

  private readonly gridEl = viewChild<ElementRef<HTMLElement>>('grid');

  private readonly naturalSizes = signal<ReadonlyMap<string, NaturalSize>>(new Map());
  private readonly tileRect = signal<NaturalSize>({ width: 0, height: 0 });
  private drag: DragState | null = null;

  protected readonly quad = computed(() => this.compare.entries().length > 2);
  protected readonly isZoomed = computed(
    () => this.compare.eyeZoom() || this.compare.zoom() > 1.001,
  );

  constructor() {
    const destroyRef = inject(DestroyRef);

    // Move focus into the dialog on mount for keyboard & screen reader accessibility.
    afterNextRender(() => {
      this.host.focus({ preventScroll: true });
      const el = this.gridEl()?.nativeElement;
      if (!el) return;
      const updateSize = () => {
        const firstTile = el.querySelector<HTMLElement>('.tile-stage');
        const rect = firstTile?.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          this.tileRect.set({ width: rect.width, height: rect.height });
        }
      };
      updateSize();
      const observer = new ResizeObserver(updateSize);
      observer.observe(el);
      destroyRef.onDestroy(() => observer.disconnect());
    });

    // Eagerly analyze compared photos (read-only, cached in PortraitQualityStore) so eye zoom
    // and sharpness badges appear immediately.
    effect(() => {
      const scanId = this.photos.opened()?.scanId;
      const ids = this.compare.photoIds();
      if (!scanId || ids.length === 0) return;
      untracked(() => void this.quality.analyzeBatch(scanId, ids));
    });
  }

  protected imageSrc(photo: PhotoEntry): string {
    const scanId = this.photos.opened()?.scanId ?? '';
    const editHash = this.photos.editHashOf(photo.id);
    return this.images.photoUrl(scanId, photo, 1600, editHash);
  }

  protected onImageLoad(photo: PhotoEntry, event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
    this.naturalSizes.update((all) => {
      const cur = all.get(photo.id);
      if (cur && cur.width === img.naturalWidth && cur.height === img.naturalHeight) return all;
      const next = new Map(all);
      next.set(photo.id, { width: img.naturalWidth, height: img.naturalHeight });
      return next;
    });
  }

  protected imageStyle(photo: PhotoEntry): Record<string, string> {
    const eyeZoom = this.compare.eyeZoom();
    const zoom = this.compare.zoom();
    const pan = this.compare.panOf(photo.id);
    const tile = this.tileRect();

    if (!eyeZoom && zoom <= 1.001) {
      return {
        width: '100%',
        height: '100%',
        objectFit: 'contain',
        transform: 'none',
      };
    }

    const nat = this.naturalSizes().get(photo.id);
    const dpr = globalThis.devicePixelRatio || 1;
    if (eyeZoom) {
      const report = this.quality.reportOf(photo.id);
      const eye = report?.primaryEye ?? [0.5, 0.5];
      // Show 1:1 device pixels (or at least 2x fitted tile width on small fixtures so zoom is obvious).
      const baseW = nat
        ? Math.max(nat.width / dpr, tile.width * 1.8)
        : Math.max(tile.width * 2, 1200);
      const baseH = nat ? (baseW * nat.height) / nat.width : Math.max(tile.height * 2, 800);
      const imgW = baseW * zoom;
      const imgH = baseH * zoom;
      const tx = (0.5 - eye[0]) * imgW + pan.x;
      const ty = (0.5 - eye[1]) * imgH + pan.y;
      return {
        width: `${imgW}px`,
        height: `${imgH}px`,
        maxWidth: 'none',
        maxHeight: 'none',
        objectFit: 'fill',
        transform: `translate3d(${tx}px, ${ty}px, 0)`,
      };
    }

    return {
      width: '100%',
      height: '100%',
      objectFit: 'contain',
      transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
    };
  }

  protected qualitySummary(report: PhotoQualityReport): string {
    const score = Math.round(report.bestSharpness);
    const state = report.anyClosed
      ? this.t.compareEyesClosed
      : report.anySquinting
        ? this.t.compareEyesSquinting
        : this.t.compareEyesOpen;
    return `${state} · ${score}`;
  }

  protected rate(photo: PhotoEntry, n: Exclude<Rating, 0>): void {
    if (!this.writable()) return;
    const current = this.photos.tagsOf(photo.id).rating;
    void this.photos.setRating([photo.id], current === n ? 0 : n);
  }

  protected toggleColor(photo: PhotoEntry, color: ColorLabel): void {
    if (!this.writable()) return;
    void this.photos.toggleColor([photo.id], color);
  }

  protected toggleRejected(photo: PhotoEntry): void {
    if (!this.writable()) return;
    void this.photos.toggleRejected([photo.id]);
  }

  protected openInViewer(photo: PhotoEntry): void {
    this.compare.close();
    this.viewer.show(photo.id);
  }

  protected removeTile(photo: PhotoEntry, e: Event): void {
    e.stopPropagation();
    this.compare.remove(photo.id);
  }

  protected onTileDown(photo: PhotoEntry, index: number, e: PointerEvent): void {
    this.compare.focusIndex(index);
    if (e.button !== 0 || !this.isZoomed()) return;
    e.preventDefault();
    this.drag = {
      photoId: photo.id,
      pointerId: e.pointerId,
      lastX: e.clientX,
      lastY: e.clientY,
    };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }

  protected onTileMove(e: PointerEvent): void {
    if (!this.drag || this.drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - this.drag.lastX;
    const dy = e.clientY - this.drag.lastY;
    this.drag.lastX = e.clientX;
    this.drag.lastY = e.clientY;
    this.compare.panBy(this.drag.photoId, dx, dy);
  }

  protected onTileUp(e: PointerEvent): void {
    if (this.drag && this.drag.pointerId === e.pointerId) {
      this.drag = null;
    }
  }

  protected onTileWheel(index: number, e: WheelEvent): void {
    e.preventDefault();
    this.compare.focusIndex(index);
    this.compare.zoomBy(wheelFactor(e.deltaY, e.deltaMode, e.ctrlKey));
  }

  protected onTileDblClick(index: number): void {
    this.compare.focusIndex(index);
    this.compare.toggleEyeZoom();
  }

  protected onKeyDown(e: KeyboardEvent): void {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target as Element | null;
    const inButton = target instanceof HTMLButtonElement;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      this.compare.stepFocus(1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      this.compare.stepFocus(-1);
    } else if (e.key === 'Enter' && !inButton) {
      const photo = this.compare.activePhoto();
      if (!photo) return;
      e.preventDefault();
      e.stopPropagation();
      this.openInViewer(photo);
    } else if ((e.key === 'Backspace' || e.key === 'Delete') && !inButton) {
      const id = this.compare.activePhotoId();
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      this.compare.remove(id);
    } else if (e.key === 'z' || e.key === 'Z') {
      e.preventDefault();
      e.stopPropagation();
      this.compare.toggleEyeZoom();
    } else if (e.key === 's' || e.key === 'S') {
      e.preventDefault();
      e.stopPropagation();
      this.compare.toggleSync();
    }
  }
}
