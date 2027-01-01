import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  output,
  signal,
  untracked,
  viewChild,
  ViewEncapsulation,
} from '@angular/core';
import { ImagesApi } from '../../core/photos/images-api';
import { createLiveEditPipeline, LiveEditPipeline } from '../editor/canvas-pipeline';
import { CropOverlay } from '../editor/crop-overlay';
import { clamp, linearRgbToOklab, srgbToLinear } from '../editor/edit-math';
import { EDITOR_TEXTS } from '../editor/editor-texts';
import { EditorStore } from '../editor/editor.store';
import { LineHealOverlay } from '../editor/line-heal-overlay';
import { MaskOverlay } from '../editor/mask-overlay';
import { SpotOverlay } from '../editor/spot-overlay';
import { countPixels } from '../inspector/histogram-math';
import { anchorAt, MenuAnchor } from '../menus/context-menu.service';
import { PhotosStore } from '../photos/photos.store';
import { DOUBLE_MS, SLOP, swipe } from './gestures';
import { ViewerImages } from './viewer-images';
import { VIEWER_TEXTS } from './viewer-texts';
import { ViewerStore } from './viewer.store';
import { Point, wheelFactor } from './zoom-math';

/** Minimum interval between live histogram readbacks (~15 fps, `A54`). */
const HISTOGRAM_THROTTLE_MS = 66;

/** A pointer that is down on the photo. */
interface Press {
  readonly id: number;
  readonly touch: boolean;
  readonly x: number;
  readonly y: number;
  /** Where the photo was; `null` = it is not zoomed in, there is nothing to move. */
  readonly pan: Point | null;
  moved: boolean;
}

/**
 * The photo itself: lays the images over each other, moves them with one transform (A32) and
 * understands pointers: the wheel zooms at the pointer, a click switches between fit and 100 %,
 * dragging moves a zoomed photo; fingers as in E15. In editor mode (`A54`) it renders the live
 * WebGL2 / Canvas2D non-destructive preview seamlessly inside the same transform box.
 */
@Component({
  selector: 'app-viewer-stage',
  imports: [CropOverlay, LineHealOverlay, MaskOverlay, SpotOverlay],
  template: `
    <div #stageBox class="stage-box">
      <div
        #box
        class="picture"
        [style.width.px]="viewer.placement()?.width"
        [style.height.px]="viewer.placement()?.height"
        [style.transform]="viewer.placement()?.transform"
      >
        <div #imgLayers class="img-layers" [class.hidden-layers]="showLiveCanvas()"></div>
        @if (editor.active()) {
          <canvas #liveCanvas class="live-canvas" [class.ready]="liveReady()"></canvas>
          @if (editor.effectiveCompareMode() === 'split') {
            <canvas
              #origCanvas
              class="orig-canvas"
              [class.ready]="liveReady()"
              [style.clip-path]="splitClip()"
            ></canvas>
            <div
              class="split-divider"
              role="slider"
              tabindex="0"
              [attr.aria-label]="et.splitSlider"
              aria-valuemin="2"
              aria-valuemax="98"
              [attr.aria-valuenow]="splitPercent()"
              [style.left.%]="splitPercent()"
              (pointerdown)="startSplitDrag($event)"
              (pointermove)="moveSplitDrag($event)"
              (pointerup)="endSplitDrag($event)"
              (pointercancel)="endSplitDrag($event)"
              (keydown)="onSplitKey($event)"
            >
              <span class="split-knob" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="16" height="16">
                  <path d="M9 7l-5 5 5 5M15 7l5 5-5 5" />
                </svg>
              </span>
            </div>
          }
          @if (editor.cropMode()) {
            <div
              class="crop-host"
              [style]="cropBoxStyle()"
              [style.--pc-crop-toolbar-max-w.px]="cropToolbarMaxWidth()"
            >
              <app-crop-overlay
                [initial]="editor.cropInitial()"
                [imageSize]="cropImageSize()"
                [disabled]="!editor.writable()"
                (previewChange)="editor.updateCropPreview($event)"
                (apply)="editor.applyCrop($event)"
                (cancel)="editor.cancelCrop()"
              />
            </div>
          } @else if (editor.effectiveCompareMode() !== 'original' && editor.lineHealMode()) {
            <div class="line-host interactive" [style]="cropBoxStyle()">
              <app-line-heal-overlay
                [imageSize]="cropImageSize()"
                [sampleLabAt]="sampleSourceLabAt"
              />
            </div>
          } @else if (
            editor.effectiveCompareMode() !== 'original' &&
            (editor.spotHealMode() || (editor.spotPinsVisible() && editor.hasSpots()))
          ) {
            <div
              class="spot-host"
              [class.interactive]="editor.spotHealMode()"
              [style]="cropBoxStyle()"
            >
              <app-spot-overlay [imageSize]="cropImageSize()" />
            </div>
          } @else if (
            editor.effectiveCompareMode() !== 'original' &&
            (editor.maskTool() !== 'none' || editor.hoveredShapeId() !== null)
          ) {
            <div
              class="mask-host"
              [class.interactive]="editor.maskTool() !== 'none'"
              [style]="cropBoxStyle()"
            >
              <app-mask-overlay [imageSize]="cropImageSize()" [sampleLabAt]="sampleSourceLabAt" />
            </div>
          }
        }
      </div>
    </div>
    @if (editor.active() && editor.effectiveCompareMode() === 'original') {
      <span class="compare-badge left" aria-live="polite">{{ et.originalBadge }}</span>
    } @else if (editor.active() && editor.effectiveCompareMode() === 'split') {
      <span class="compare-badge left">{{ et.originalBadge }}</span>
      <span class="compare-badge right">{{ et.editedBadge }}</span>
    }
    @if (message(); as m) {
      <div class="problem" [class.below]="images.layers().length > 0">
        <p class="what">{{ m.what }}</p>
        <p>{{ m.why }}</p>
      </div>
    } @else if (images.layers().length === 0 && !liveReady()) {
      <p class="waiting">{{ t.loading }}</p>
    }
  `,
  styleUrl: './viewer-stage.css',
  // the images are not made by the template
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    tabindex: '0',
    role: 'group',
    '[attr.aria-label]': 'viewer.photo()?.name',
    '[class.zoomed]': 'viewer.zoomed()',
    // a small photo is at 100 % already
    '[class.whole]': 'viewer.actual() && !viewer.zoomed()',
    '[class.dragging]': 'dragging()',
    '[class.cropping]': 'editor.cropMode()',
    '(pointerdown)': 'down($event)',
    '(pointermove)': 'move($event)',
    '(pointerup)': 'up($event)',
    '(pointercancel)': 'cancel($event)',
    '(wheel)': 'wheel($event)',
    '(gesturestart)': 'pinch($event)',
    '(gesturechange)': 'pinch($event)',
  },
})
export class ViewerStage {
  protected readonly viewer = inject(ViewerStore);
  protected readonly editor = inject(EditorStore);
  protected readonly images = inject(ViewerImages);
  private readonly urls = inject(ImagesApi);
  private readonly photos = inject(PhotosStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly doc = inject(DOCUMENT);
  private readonly window = this.doc.defaultView;
  protected readonly t = VIEWER_TEXTS;
  protected readonly et = EDITOR_TEXTS;

  /** One tap of a finger. */
  readonly tapped = output<void>();

  private readonly stageBox = viewChild.required<ElementRef<HTMLElement>>('stageBox');
  private readonly box = viewChild.required<ElementRef<HTMLElement>>('box');
  private readonly imgLayers = viewChild.required<ElementRef<HTMLElement>>('imgLayers');
  private readonly liveCanvas = viewChild<ElementRef<HTMLCanvasElement>>('liveCanvas');
  private readonly origCanvas = viewChild<ElementRef<HTMLCanvasElement>>('origCanvas');

  private readonly hostSize = signal(
    { width: 0, height: 0 },
    { equal: (a, b) => a.width === b.width && a.height === b.height },
  );
  private readonly sourceWidth = computed<1600 | 2560>(() => {
    const outer = this.hostSize();
    const basis = outer.width > 0 && outer.height > 0 ? outer : this.viewer.stage();
    return Math.max(basis.width, basis.height) * this.viewer.dpr() > 1600 ? 2560 : 1600;
  });
  protected readonly cropToolbarMaxWidth = computed(() => {
    const outer = this.hostSize().width;
    const width = outer > 0 ? outer : this.viewer.stage().width;
    return Math.max(240, width - 24);
  });
  protected readonly dragging = signal(false);
  protected readonly liveReady = signal(false);
  protected readonly showLiveCanvas = computed(() => this.editor.active() && this.liveReady());
  protected readonly splitPercent = computed(() => Math.round(this.editor.splitPos() * 100));
  protected readonly splitClip = computed(
    () => `inset(0 ${(100 - this.editor.splitPos() * 100).toFixed(2)}% 0 0)`,
  );
  private readonly liveRenderedSize = signal<{ width: number; height: number } | null>(null, {
    equal: (a, b) => a?.width === b?.width && a?.height === b?.height,
  });
  protected readonly cropImageSize = computed(() => {
    const rendered = this.liveRenderedSize();
    if (rendered) return rendered;
    const pic = this.viewer.picture()?.size;
    return pic ?? { width: 1600, height: 1067 };
  });
  protected readonly cropBoxStyle = computed(() => {
    const placement = this.viewer.placement();
    const img = this.liveRenderedSize();
    if (!placement || !img || img.width <= 0 || img.height <= 0) {
      return { left: '0px', top: '0px', width: '100%', height: '100%' };
    }
    const boxRatio = placement.width / placement.height;
    const imgRatio = img.width / img.height;
    if (Math.abs(boxRatio - imgRatio) < 0.01) {
      return { left: '0px', top: '0px', width: '100%', height: '100%' };
    }
    if (imgRatio > boxRatio) {
      const h = placement.width / imgRatio;
      return {
        left: '0px',
        top: `${(placement.height - h) / 2}px`,
        width: `${placement.width}px`,
        height: `${h}px`,
      };
    }
    const w = placement.height * imgRatio;
    return {
      left: `${(placement.width - w) / 2}px`,
      top: '0px',
      width: `${w}px`,
      height: `${placement.height}px`,
    };
  });

  private press: Press | null = null;
  private readonly fingers = new Set<number>();
  private clickedAt = -Infinity;
  private tapTimer: ReturnType<typeof setTimeout> | undefined;
  private pinched = 1;
  private splitPointerId: number | null = null;

  // Live edit pipeline state
  private pipeline: LiveEditPipeline | null = null;
  private pipelineCanvas: HTMLCanvasElement | null = null;
  private loadedSourceImg: HTMLImageElement | null = null;
  private loadedSourceKey: string | null = null;
  private sampleCanvas: HTMLCanvasElement | null = null;
  private sampleCtx: CanvasRenderingContext2D | null = null;
  private histTimer: ReturnType<typeof setTimeout> | undefined;
  private lastHistAt = 0;

  /** Samples Oklab `(L, a, b)` at normalized `(nx, ny)` from the loaded working photo (`A82`, `E50`). */
  protected readonly sampleSourceLabAt = (
    nx: number,
    ny: number,
  ): readonly [number, number, number] | null => {
    const img = this.loadedSourceImg;
    if (!img) return null;
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w <= 0 || h <= 0) return null;
    try {
      if (!this.sampleCanvas) {
        this.sampleCanvas = this.doc.createElement('canvas');
        this.sampleCanvas.width = 1;
        this.sampleCanvas.height = 1;
        this.sampleCtx = this.sampleCanvas.getContext('2d', { willReadFrequently: true });
      }
      const ctx = this.sampleCtx;
      if (!ctx) return null;
      const sx = Math.min(w - 1, Math.max(0, Math.floor(clamp(nx, 0, 1) * w)));
      const sy = Math.min(h - 1, Math.max(0, Math.floor(clamp(ny, 0, 1) * h)));
      ctx.drawImage(img, sx, sy, 1, 1, 0, 0, 1, 1);
      const px = ctx.getImageData(0, 0, 1, 1).data;
      return linearRgbToOklab(
        srgbToLinear(px[0] / 255),
        srgbToLinear(px[1] / 255),
        srgbToLinear(px[2] / 255),
      );
    } catch {
      return null;
    }
  };

  protected readonly message = computed(() => {
    const problem = this.images.problem();
    return problem && { what: this.t[problem], why: this.t[`${problem}Why`] };
  });

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => {
      clearTimeout(this.tapTimer);
      clearTimeout(this.histTimer);
      this.disposePipeline();
    });
    afterNextRender(() => {
      const stageEl = this.stageBox().nativeElement;
      this.measureHost(this.host.getBoundingClientRect());
      this.measure(stageEl.getBoundingClientRect());
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === this.host) this.measureHost(entry.contentRect);
          else if (entry.target === stageEl) this.measure(entry.contentRect);
        }
      });
      observer.observe(this.host);
      observer.observe(stageEl);
      destroyRef.onDestroy(() => observer.disconnect());
      this.focus();
    });
    destroyRef.onDestroy(this.watchDpr());
    afterRenderEffect(() => {
      const name = this.viewer.photo()?.name ?? '';
      this.lay(this.imgLayers().nativeElement, this.images.layers(), name);
    });

    // Load unedited working image when editor mode is active or photo changes.
    effect((onCleanup) => {
      const active = this.editor.active();
      const photo = this.viewer.photo();
      const scanId = this.photos.opened()?.scanId ?? null;
      const canvas = this.liveCanvas()?.nativeElement ?? null;
      const width = this.sourceWidth();

      if (!active || !photo || !scanId || !canvas) {
        untracked(() => {
          this.liveReady.set(false);
          this.liveRenderedSize.set(null);
          if (!active) this.disposePipeline();
        });
        return;
      }

      const key = `${scanId}:${photo.id}:${width}`;
      if (this.loadedSourceKey === key && this.loadedSourceImg && this.pipelineCanvas === canvas) {
        return;
      }

      let cancelled = false;
      const img = this.doc.createElement('img');
      img.crossOrigin = 'anonymous';
      const url = this.urls.uneditedUrl(scanId, photo, width);
      img.onload = () => {
        if (cancelled) return;
        this.loadedSourceKey = key;
        this.loadedSourceImg = img;
        this.attachAndRenderSource(canvas, img);
      };
      img.onerror = () => {
        if (cancelled) return;
        this.liveReady.set(false);
      };
      img.src = url;
      onCleanup(() => {
        cancelled = true;
        img.onload = img.onerror = null;
      });
    });

    // Re-render live pipeline whenever ops / compareMode / cropPreview / maskOverlay change.
    effect(() => {
      const active = this.editor.active();
      const ready = this.liveReady();
      const ops = this.editor.renderOps();
      const overlay = this.editor.activeMaskOverlay();
      const compare = this.editor.effectiveCompareMode();
      const origEl = this.origCanvas()?.nativeElement ?? null;

      if (!active || !ready || !this.pipeline) return;
      untracked(() => {
        const rendered = this.pipeline!.render(ops, overlay);
        if (rendered) this.liveRenderedSize.set(rendered);
        if (compare === 'split' && origEl && this.loadedSourceImg) {
          this.drawOriginalCanvas(origEl, this.loadedSourceImg);
        }
        this.scheduleHistogramSample();
      });
    });
  }

  focus(): void {
    this.host.focus({ preventScroll: true });
  }

  /** Where a menu opens that no pointer asked for. */
  centre(): MenuAnchor {
    return anchorAt(this.host, true);
  }

  private attachAndRenderSource(canvas: HTMLCanvasElement, img: HTMLImageElement): void {
    try {
      if (this.pipelineCanvas !== canvas || !this.pipeline) {
        this.disposePipeline();
        this.pipelineCanvas = canvas;
        this.pipeline = createLiveEditPipeline(canvas, this.doc, () => {
          // On WebGL context loss fall back cleanly on next render
          if (this.loadedSourceImg && this.pipelineCanvas) {
            this.disposePipeline();
            this.attachAndRenderSource(this.pipelineCanvas, this.loadedSourceImg);
          }
        });
      }
      this.pipeline.setSource(img);
      const rendered = this.pipeline.render(
        this.editor.renderOps(),
        this.editor.activeMaskOverlay(),
      );
      if (!rendered) {
        this.liveReady.set(false);
        return;
      }
      this.liveRenderedSize.set(rendered);
      const origEl = this.origCanvas()?.nativeElement;
      if (origEl) this.drawOriginalCanvas(origEl, img);
      this.liveReady.set(true);
      this.scheduleHistogramSample(true);
    } catch {
      this.liveReady.set(false);
    }
  }

  private drawOriginalCanvas(canvas: HTMLCanvasElement, img: HTMLImageElement): void {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w <= 0 || h <= 0) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    ctx?.drawImage(img, 0, 0, w, h);
  }

  private scheduleHistogramSample(immediate = false): void {
    const sample = () => {
      this.lastHistAt = Date.now();
      const rgba = this.pipeline?.sampleHistogramRgba();
      if (rgba) this.editor.liveHistogramBins.set(countPixels(rgba));
    };
    const elapsed = Date.now() - this.lastHistAt;
    if (immediate || elapsed >= HISTOGRAM_THROTTLE_MS) {
      clearTimeout(this.histTimer);
      this.histTimer = undefined;
      sample();
      return;
    }
    if (this.histTimer !== undefined) return;
    this.histTimer = setTimeout(() => {
      this.histTimer = undefined;
      sample();
    }, HISTOGRAM_THROTTLE_MS - elapsed);
  }

  private disposePipeline(): void {
    this.pipeline?.dispose();
    this.pipeline = null;
    this.pipelineCanvas = null;
    this.loadedSourceImg = null;
    this.loadedSourceKey = null;
  }

  // ---- split compare divider ---------------------------------------------------------------

  protected startSplitDrag(e: PointerEvent): void {
    e.stopPropagation();
    e.preventDefault();
    this.splitPointerId = e.pointerId;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.updateSplitFromClientX(e.clientX);
  }

  protected moveSplitDrag(e: PointerEvent): void {
    if (this.splitPointerId !== e.pointerId) return;
    e.stopPropagation();
    this.updateSplitFromClientX(e.clientX);
  }

  protected endSplitDrag(e: PointerEvent): void {
    if (this.splitPointerId !== e.pointerId) return;
    e.stopPropagation();
    this.splitPointerId = null;
  }

  protected onSplitKey(e: KeyboardEvent): void {
    const step = e.shiftKey ? 0.1 : 0.02;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      this.editor.setSplitPos(this.editor.splitPos() - step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      this.editor.setSplitPos(this.editor.splitPos() + step);
    }
  }

  private updateSplitFromClientX(clientX: number): void {
    const rect = this.box().nativeElement.getBoundingClientRect();
    if (rect.width <= 0) return;
    this.editor.setSplitPos((clientX - rect.left) / rect.width);
  }

  // ---- stage sizing & image layers ---------------------------------------------------------

  private measure({ width, height }: DOMRectReadOnly): void {
    this.viewer.stage.set({ width, height });
  }

  private measureHost({ width, height }: DOMRectReadOnly): void {
    this.hostSize.set({ width, height });
  }

  /** The window moved to another display, or the page was zoomed. */
  private watchDpr(): () => void {
    let query: MediaQueryList | undefined;
    const changed = () => {
      query?.removeEventListener('change', changed);
      const dpr = this.window?.devicePixelRatio || 1;
      this.viewer.dpr.set(dpr);
      query = this.window?.matchMedia?.(`(resolution: ${dpr}dppx)`);
      query?.addEventListener('change', changed);
    };
    changed();
    return () => query?.removeEventListener('change', changed);
  }

  /** Images that stay are not touched; a new one fades in only over the same photo. */
  private lay(box: HTMLElement, images: readonly HTMLImageElement[], name: string): void {
    for (const old of Array.from(box.children)) {
      if (!images.includes(old as HTMLImageElement)) old.remove();
    }
    const over = box.childElementCount > 0;
    images.forEach((img, i) => {
      img.alt = i === images.length - 1 ? name : '';
      if (img.parentElement === box) return;
      img.classList.toggle('appear', over);
      box.insertBefore(img, box.children[i] ?? null);
    });
  }

  // ---- pointers ---------------------------------------------------------------------------

  protected down(e: PointerEvent): void {
    if (
      this.editor.cropMode() ||
      this.editor.maskTool() !== 'none' ||
      this.editor.spotHealMode() ||
      this.editor.lineHealMode()
    ) {
      return;
    }
    if (e.isPrimary) this.fingers.clear();
    this.fingers.add(e.pointerId);
    // a second finger: neither a tap nor a swipe any more
    if (this.fingers.size > 1) return this.release();
    if (e.button !== 0 || e.ctrlKey) return;
    this.press = {
      id: e.pointerId,
      touch: e.pointerType === 'touch',
      x: e.clientX,
      y: e.clientY,
      pan: this.viewer.zoomed() ? this.viewer.position() : null,
      moved: false,
    };
    // the drag goes on beyond the edge of the stage
    this.host.setPointerCapture?.(e.pointerId);
  }

  protected move(e: PointerEvent): void {
    const press = this.press;
    if (!press || press.id !== e.pointerId) return;
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (!press.moved && Math.hypot(dx, dy) < (press.touch ? SLOP.touch : SLOP.mouse)) return;
    press.moved = true;
    if (!press.pan) return;
    this.dragging.set(true);
    this.viewer.panTo({ x: press.pan.x + dx, y: press.pan.y + dy });
  }

  protected up(e: PointerEvent): void {
    const press = this.press;
    this.fingers.delete(e.pointerId);
    if (!press || press.id !== e.pointerId) return;
    this.release();
    if (!press.moved) {
      if (press.touch) this.tap(e);
      else this.click(e);
      return;
    }
    if (!press.touch || press.pan) return;
    const by = swipe(
      e.clientX - press.x,
      e.clientY - press.y,
      press.x,
      this.window?.innerWidth ?? Infinity,
    );
    if (by) this.photos.step(by);
  }

  protected cancel(e: PointerEvent): void {
    this.fingers.delete(e.pointerId);
    this.release();
  }

  /** What was pressed is neither a click nor a drag any more. */
  release(): void {
    this.press = null;
    this.dragging.set(false);
  }

  /** A double click is one click: the second one would undo the first. */
  private click(e: PointerEvent): void {
    const second = Date.now() - this.clickedAt < DOUBLE_MS;
    this.clickedAt = second ? -Infinity : Date.now();
    if (!second) this.viewer.toggleActual(this.point(e));
  }

  private tap(e: PointerEvent): void {
    if (this.tapTimer !== undefined) {
      clearTimeout(this.tapTimer);
      this.tapTimer = undefined;
      this.viewer.toggleActual(this.point(e));
      return;
    }
    this.tapTimer = setTimeout(() => {
      this.tapTimer = undefined;
      this.tapped.emit();
    }, DOUBLE_MS);
  }

  protected wheel(e: WheelEvent): void {
    if (this.editor.cropMode()) return;
    if (
      (this.editor.maskTool() !== 'none' ||
        this.editor.spotHealMode() ||
        this.editor.lineHealMode()) &&
      e.altKey
    ) {
      return;
    }
    // the browser would zoom the whole page
    e.preventDefault();
    this.viewer.zoomBy(wheelFactor(e.deltaY, e.deltaMode, e.ctrlKey), this.point(e));
  }

  /** WebKit on a Mac has its own events for a pinch on the trackpad instead of a wheel. */
  protected pinch(e: Event): void {
    if (this.editor.cropMode()) return;
    e.preventDefault();
    // on a tablet these come with two fingers on the glass (no pinch there yet, E15)
    if (this.fingers.size > 0) return;
    const { scale, clientX, clientY } = e as Event & {
      scale: number;
      clientX: number;
      clientY: number;
    };
    if (e.type === 'gesturechange' && scale > 0) {
      this.viewer.zoomBy(scale / this.pinched, this.point({ clientX, clientY }));
    }
    this.pinched = scale || 1;
  }

  /** From the middle of the stage. */
  private point(e: { clientX: number; clientY: number }): Point {
    const { left, top, width, height } = this.host.getBoundingClientRect();
    return { x: e.clientX - left - width / 2, y: e.clientY - top - height / 2 };
  }
}
