import {
  ChangeDetectionStrategy,
  Component,
  effect,
  ElementRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { Bins, countPixels, curves } from './histogram-math';
import { INSPECTOR_TEXTS } from './inspector-texts';
import { INFO_DELAY_MS } from './photo-info.store';

/** Size of the drawing; the style stretches it to the width of the inspector. */
const WIDTH = 512;
const HEIGHT = 176;

/**
 * The RGB histogram of a photo, counted from its small thumbnail in the browser (A36). What was
 * there stays until the next one is ready: no flicker while somebody goes through the photos.
 */
@Component({
  selector: 'app-histogram',
  template: `
    <canvas
      #canvas
      role="img"
      [class.gone]="state() !== 'shown'"
      [attr.aria-label]="t.histogram"
      [attr.width]="width"
      [attr.height]="height"
    ></canvas>
    @if (state() === 'failed') {
      <p>{{ t.noHistogram }}</p>
    }
  `,
  styleUrl: './histogram.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Histogram {
  /** Address of the thumbnail; `null` = nothing to show. */
  readonly src = input.required<string | null>();
  /** Live RGB histogram bins from the active editor canvas (takes precedence over `src`). */
  readonly liveBins = input<Bins | null>(null);

  protected readonly t = INSPECTOR_TEXTS;
  protected readonly width = WIDTH;
  protected readonly height = HEIGHT;
  protected readonly state = signal<'empty' | 'shown' | 'failed'>('empty');
  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly doc = inject(DOCUMENT);

  constructor() {
    effect((onCleanup) => {
      const live = this.liveBins();
      if (live) {
        try {
          this.draw(live);
          this.state.set('shown');
        } catch {
          // jsdom / missing 2d context
        }
        return;
      }
      const src = this.src();
      if (src === null) {
        this.state.set('empty');
        return;
      }
      const image = new Image();
      // without it the desktop window may show the picture but not read its pixels
      image.crossOrigin = 'anonymous';
      image.onload = () => this.show(image);
      image.onerror = () => this.state.set('failed');
      const timer = setTimeout(() => (image.src = src), INFO_DELAY_MS);
      onCleanup(() => {
        clearTimeout(timer);
        image.onload = image.onerror = null;
      });
    });
  }

  private show(image: HTMLImageElement): void {
    try {
      this.draw(countPixels(this.pixels(image)));
      this.state.set('shown');
    } catch {
      // the browser does not let us read the pixels
      this.state.set('failed');
    }
  }

  private pixels(image: HTMLImageElement): Uint8ClampedArray {
    const canvas = this.doc.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('no canvas');
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, canvas.width, canvas.height).data;
  }

  private draw(bins: Bins): void {
    const canvas = this.canvas().nativeElement;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas');
    const style = getComputedStyle(canvas);
    context.clearRect(0, 0, WIDTH, HEIGHT);
    // light adds up: where all three channels are, it is white
    context.globalCompositeOperation = 'lighter';
    for (const [channel, heights] of Object.entries(curves(bins))) {
      context.fillStyle = style.getPropertyValue(`--color-histogram-${channel}`);
      context.beginPath();
      context.moveTo(0, HEIGHT);
      heights.forEach((h, i) => context.lineTo((i / 255) * WIDTH, HEIGHT * (1 - h * 0.96)));
      context.lineTo(WIDTH, HEIGHT);
      context.fill();
    }
  }
}
