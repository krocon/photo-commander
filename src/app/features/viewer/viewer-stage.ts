import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  output,
  signal,
  viewChild,
  ViewEncapsulation,
} from '@angular/core';
import { anchorAt, MenuAnchor } from '../menus/context-menu.service';
import { PhotosStore } from '../photos/photos.store';
import { DOUBLE_MS, SLOP, swipe } from './gestures';
import { ViewerImages } from './viewer-images';
import { VIEWER_TEXTS } from './viewer-texts';
import { ViewerStore } from './viewer.store';
import { Point, wheelFactor } from './zoom-math';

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
 * dragging moves a zoomed photo; fingers as in E15.
 */
@Component({
  selector: 'app-viewer-stage',
  template: `
    <div
      #box
      class="picture"
      [style.width.px]="viewer.placement()?.width"
      [style.height.px]="viewer.placement()?.height"
      [style.transform]="viewer.placement()?.transform"
    ></div>
    @if (message(); as m) {
      <div class="problem" [class.below]="images.layers().length > 0">
        <p class="what">{{ m.what }}</p>
        <p>{{ m.why }}</p>
      </div>
    } @else if (images.layers().length === 0) {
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
  protected readonly images = inject(ViewerImages);
  private readonly photos = inject(PhotosStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly window = inject(DOCUMENT).defaultView;
  protected readonly t = VIEWER_TEXTS;

  /** One tap of a finger. */
  readonly tapped = output<void>();

  private readonly box = viewChild.required<ElementRef<HTMLElement>>('box');
  protected readonly dragging = signal(false);
  private press: Press | null = null;
  private readonly fingers = new Set<number>();
  private clickedAt = -Infinity;
  private tapTimer: ReturnType<typeof setTimeout> | undefined;
  private pinched = 1;

  protected readonly message = computed(() => {
    const problem = this.images.problem();
    return problem && { what: this.t[problem], why: this.t[`${problem}Why`] };
  });

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => clearTimeout(this.tapTimer));
    afterNextRender(() => {
      this.measure(this.host.getBoundingClientRect());
      const observer = new ResizeObserver((entries) => {
        const last = entries.at(-1);
        if (last) this.measure(last.contentRect);
      });
      observer.observe(this.host);
      destroyRef.onDestroy(() => observer.disconnect());
      this.focus();
    });
    destroyRef.onDestroy(this.watchDpr());
    afterRenderEffect(() => {
      const name = this.viewer.photo()?.name ?? '';
      this.lay(this.box().nativeElement, this.images.layers(), name);
    });
  }

  focus(): void {
    this.host.focus({ preventScroll: true });
  }

  /** Where a menu opens that no pointer asked for. */
  centre(): MenuAnchor {
    return anchorAt(this.host, true);
  }

  private measure({ width, height }: DOMRectReadOnly): void {
    this.viewer.stage.set({ width, height });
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
    // the browser would zoom the whole page
    e.preventDefault();
    this.viewer.zoomBy(wheelFactor(e.deltaY, e.deltaMode, e.ctrlKey), this.point(e));
  }

  /** WebKit on a Mac has its own events for a pinch on the trackpad instead of a wheel. */
  protected pinch(e: Event): void {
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
