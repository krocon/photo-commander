import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import type { SpotHealEntry } from '../../core/sidecar/sidecar.models';
import type { ImageDimensions } from './crop-overlay';
import { clamp } from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore } from './editor.store';

interface SpotDrag {
  readonly pointerId: number;
  readonly spotId: string;
  readonly part: 'target' | 'source';
}

interface RenderedSpot {
  readonly spot: SpotHealEntry;
  readonly index: number;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly tx: number;
  readonly ty: number;
  readonly sx: number;
  readonly sy: number;
  readonly r: number;
  readonly showSource: boolean;
}

/**
 * Interactive stage overlay for `spotHeal` (`E43`):
 * - 1-click blemish healing with automatic clean neighbor source selection
 * - Draggable target & source circles with connecting line (pointer + keyboard arrow nudge)
 * - Live circular cursor resized via `,` / `.` or `Alt+Scroll`
 * - Pin visibility toggle via `Shift+Q`.
 */
@Component({
  selector: 'app-spot-overlay',
  templateUrl: './spot-overlay.html',
  styleUrl: './spot-overlay.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    role: 'region',
    '[attr.aria-label]': 't.spotOverlayRegion',
    '[class.interactive]': 'interactive()',
    '(pointerdown)': 'onSurfacePointerDown($event)',
    '(pointermove)': 'onSurfacePointerMove($event)',
    '(pointerup)': 'onSurfacePointerUp($event)',
    '(pointercancel)': 'onSurfacePointerUp($event)',
    '(pointerleave)': 'onSurfacePointerLeave()',
    '(wheel)': 'onWheel($event)',
  },
})
export class SpotOverlay {
  protected readonly editor = inject(EditorStore);
  protected readonly t = EDITOR_TEXTS;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly imageSize = input.required<ImageDimensions>();

  private readonly surface = viewChild<ElementRef<SVGSVGElement>>('svg');

  protected readonly interactive = computed(() => this.editor.spotHealMode());
  protected readonly cursorNorm = signal<readonly [number, number] | null>(null);
  private drag: SpotDrag | null = null;

  protected readonly safeW = computed(() => Math.max(1, this.imageSize().width));
  protected readonly safeH = computed(() => Math.max(1, this.imageSize().height));
  protected readonly longSide = computed(() => Math.max(this.safeW(), this.safeH()));
  protected readonly viewBox = computed(() => `0 0 ${this.safeW()} ${this.safeH()}`);

  protected readonly cursorSvg = computed(() => {
    if (!this.interactive() || this.drag) return null;
    const pos = this.cursorNorm();
    if (!pos) return null;
    return {
      cx: pos[0] * this.safeW(),
      cy: pos[1] * this.safeH(),
      r: this.editor.spotRadius() * this.longSide(),
    };
  });

  protected readonly renderedSpots = computed<readonly RenderedSpot[]>(() => {
    if (!this.editor.spotPinsVisible() && !this.interactive()) return [];
    const w = this.safeW();
    const h = this.safeH();
    const longSide = this.longSide();
    const selectedId = this.editor.selectedSpotId();
    const showAllSources = this.interactive();
    return this.editor.activeSpots().map((spot, idx) => {
      const selected = spot.id === selectedId;
      return {
        spot,
        index: idx + 1,
        selected,
        disabled: spot.enabled === false,
        tx: spot.target[0] * w,
        ty: spot.target[1] * h,
        sx: spot.source[0] * w,
        sy: spot.source[1] * h,
        r: spot.radius * longSide,
        showSource: selected || showAllSources,
      };
    });
  });

  protected onSurfacePointerDown(e: PointerEvent): void {
    if (!this.interactive() || e.button !== 0 || !this.editor.writable()) return;
    e.stopPropagation();
    e.preventDefault();
    const [nx, ny] = this.clientToNorm(e.clientX, e.clientY);
    void this.editor.addSpotAt(nx, ny);
  }

  protected onSurfacePointerMove(e: PointerEvent): void {
    if (!this.interactive()) return;
    const pt = this.clientToNorm(e.clientX, e.clientY);
    this.cursorNorm.set(pt);
    if (this.drag && this.drag.pointerId === e.pointerId) {
      e.stopPropagation();
      const clamped: [number, number] = [
        round4(clamp(pt[0], -0.2, 1.2)),
        round4(clamp(pt[1], -0.2, 1.2)),
      ];
      if (this.drag.part === 'target') {
        this.editor.updateSpot(this.drag.spotId, { target: clamped });
      } else {
        this.editor.updateSpot(this.drag.spotId, { source: clamped });
      }
    }
  }

  protected onSurfacePointerUp(e: PointerEvent): void {
    if (!this.drag || this.drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    this.drag = null;
    this.editor.commitGesture();
  }

  protected onSurfacePointerLeave(): void {
    if (!this.drag) this.cursorNorm.set(null);
  }

  protected onWheel(e: WheelEvent): void {
    if (!this.interactive() || !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    this.editor.adjustSpotRadius(e.deltaY < 0 ? 1 : -1);
  }

  protected startDrag(e: PointerEvent, spotId: string, part: 'target' | 'source'): void {
    if (e.button !== 0 || !this.editor.writable()) return;
    e.stopPropagation();
    e.preventDefault();
    this.editor.selectSpot(spotId);
    this.drag = { pointerId: e.pointerId, spotId, part };
    this.editor.beginGesture();
    this.host.setPointerCapture?.(e.pointerId);
  }

  protected onHandleKey(e: KeyboardEvent, spot: SpotHealEntry, part: 'target' | 'source'): void {
    if (!this.editor.writable()) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      this.editor.removeSpot(spot.id);
      return;
    }
    const step = e.shiftKey ? 0.01 : 0.0025;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;

    e.preventDefault();
    e.stopPropagation();
    const cur = part === 'target' ? spot.target : spot.source;
    const next: [number, number] = [
      round4(clamp(cur[0] + dx, -0.2, 1.2)),
      round4(clamp(cur[1] + dy, -0.2, 1.2)),
    ];
    this.editor.selectSpot(spot.id);
    if (part === 'target') this.editor.updateSpot(spot.id, { target: next });
    else this.editor.updateSpot(spot.id, { source: next });
  }

  private clientToNorm(clientX: number, clientY: number): [number, number] {
    const el = this.surface()?.nativeElement ?? this.host;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [0.5, 0.5];
    return [
      clamp((clientX - rect.left) / rect.width, -0.2, 1.2),
      clamp((clientY - rect.top) / rect.height, -0.2, 1.2),
    ];
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
