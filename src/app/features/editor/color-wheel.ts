import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  input,
  output,
  viewChild,
} from '@angular/core';
import type { ColorGradeZone } from '../../core/sidecar/sidecar.models';
import { clamp } from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';

let nextWheelId = 0;

/**
 * Accessible interactive 2D Color Grading Wheel (`A85`, `E55`):
 * - Pointer drag + touch + keyboard arrows (`ArrowLeft/Right/Up/Down`, `Shift` fine step,
 *   `0`/`Home`/double-click reset) moving a polar `(hue, sat)` vector inside an Oklab-aligned disc.
 * - Paired with a native luminance `<input type="range">` (`-100..+100`) and visible numeric values.
 */
@Component({
  selector: 'app-color-wheel',
  templateUrl: './color-wheel.html',
  styleUrl: './color-wheel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ColorWheel {
  protected readonly t = EDITOR_TEXTS;
  protected readonly uid = `pc-cw-${++nextWheelId}`;

  readonly label = input.required<string>();
  readonly value = input.required<ColorGradeZone>();
  readonly disabled = input(false);

  readonly gestureStart = output<void>();
  readonly valueChange = output<ColorGradeZone>();
  readonly gestureEnd = output<void>();

  private readonly disc = viewChild<ElementRef<HTMLElement>>('disc');
  private activePointerId: number | null = null;

  /** Knob position in percent `(0..100)` inside the circular disc (`0°` = right, `90°` = top). */
  protected readonly knobPos = computed(() => {
    const z = this.value();
    const r = clamp(z.sat, 0, 100) / 100;
    const rad = (z.hue * Math.PI) / 180;
    const x = 50 + Math.cos(rad) * r * 50;
    const y = 50 - Math.sin(rad) * r * 50;
    return { x, y };
  });

  protected readonly isNeutral = computed(() => {
    const z = this.value();
    return z.sat === 0 && z.lum === 0;
  });

  protected readonly wheelAria = computed(() => {
    const z = this.value();
    return this.t.gradeWheelAria(this.label(), z.hue, z.sat);
  });

  protected readonly wheelValueText = computed(() => {
    const z = this.value();
    return `${Math.round(z.hue)}°, ${Math.round(z.sat)} %`;
  });

  protected onPointerDown(e: PointerEvent): void {
    if (this.disabled() || e.button !== 0) return;
    e.preventDefault();
    this.activePointerId = e.pointerId;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.gestureStart.emit();
    this.updateFromClient(e.clientX, e.clientY);
  }

  protected onPointerMove(e: PointerEvent): void {
    if (this.activePointerId !== e.pointerId) return;
    this.updateFromClient(e.clientX, e.clientY);
  }

  protected onPointerUp(e: PointerEvent): void {
    if (this.activePointerId !== e.pointerId) return;
    this.activePointerId = null;
    this.gestureEnd.emit();
  }

  protected onWheelKey(e: KeyboardEvent): void {
    if (this.disabled()) return;
    if (e.key === 'Home' || e.key === '0' || e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      this.resetHueSat();
      return;
    }
    const step = e.shiftKey ? 0.02 : 0.08;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowUp') dy = step;
    else if (e.key === 'ArrowDown') dy = -step;
    else return;

    e.preventDefault();
    const cur = this.value();
    const rad = (cur.hue * Math.PI) / 180;
    const r = clamp(cur.sat, 0, 100) / 100;
    const nx = Math.cos(rad) * r + dx;
    const ny = Math.sin(rad) * r + dy;
    const nextR = Math.min(1, Math.hypot(nx, ny));
    const nextHue = nextR < 1e-4 ? 0 : (Math.atan2(ny, nx) * (180 / Math.PI) + 360) % 360;
    this.valueChange.emit({
      hue: Math.round(nextHue),
      sat: Math.round(nextR * 100),
      lum: cur.lum,
    });
  }

  protected resetHueSat(): void {
    if (this.disabled()) return;
    this.valueChange.emit({ hue: 0, sat: 0, lum: this.value().lum });
  }

  protected resetAll(): void {
    if (this.disabled()) return;
    this.valueChange.emit({ hue: 0, sat: 0, lum: 0 });
  }

  protected onLumInput(e: Event): void {
    if (this.disabled()) return;
    const raw = Number((e.target as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    const cur = this.value();
    this.valueChange.emit({ ...cur, lum: Math.round(clamp(raw, -100, 100)) });
  }

  protected resetLum(): void {
    if (this.disabled()) return;
    this.valueChange.emit({ ...this.value(), lum: 0 });
  }

  private updateFromClient(clientX: number, clientY: number): void {
    const el = this.disc()?.nativeElement;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const radius = Math.min(rect.width, rect.height) * 0.5;
    const dx = (clientX - cx) / radius;
    const dy = (cy - clientY) / radius; // +y up = +90° (yellow +b in Oklab)
    const r = Math.min(1, Math.hypot(dx, dy));
    const sat = Math.round(r * 100);
    const hue = sat === 0 ? 0 : Math.round((Math.atan2(dy, dx) * (180 / Math.PI) + 360) % 360);
    this.valueChange.emit({
      hue: hue === 360 ? 0 : hue,
      sat,
      lum: this.value().lum,
    });
  }
}
