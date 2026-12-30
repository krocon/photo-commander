import { ChangeDetectionStrategy, Component, inject, Injectable, signal } from '@angular/core';

export interface Notice {
  readonly id: number;
  readonly text: string;
  readonly kind: 'info' | 'error';
}

const SHOWN_MS = 4000;

/**
 * Short messages: `show` puts one on the screen for a moment (and says it), `say` is for screen
 * readers only (position in the grid, number of hits).
 */
@Injectable({ providedIn: 'root' })
export class NoticeService {
  readonly notice = signal<Notice | null>(null);
  readonly spoken = signal('');
  private count = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  show(text: string, kind: Notice['kind'] = 'info'): void {
    clearTimeout(this.timer);
    this.notice.set({ id: ++this.count, text, kind });
    this.timer = setTimeout(
      () => this.notice.set(null),
      kind === 'error' ? 2 * SHOWN_MS : SHOWN_MS,
    );
  }

  say(text: string): void {
    this.spoken.set(text);
  }
}

/** Once in the root component; stays reachable for screen readers behind dialogs. */
@Component({
  selector: 'app-notices',
  template: `
    <div class="visually-hidden" aria-live="polite">{{ notices.spoken() }}</div>
    <div class="area" role="status">
      @if (notices.notice(); as n) {
        <p class="notice" [class.error]="n.kind === 'error'">{{ n.text }}</p>
      }
    </div>
  `,
  styles: `
    .area {
      position: fixed;
      inset: auto 0 48px;
      z-index: 300;
      display: grid;
      justify-items: center;
      pointer-events: none;
    }
    .notice {
      max-width: min(40rem, calc(100vw - 2rem));
      margin: 0;
      padding: var(--space-2) var(--space-4);
      border: 1px solid var(--color-border);
      border-radius: var(--radius);
      background: var(--color-surface-2);
      box-shadow: var(--shadow-popup);
      color: var(--color-text);
      overflow-wrap: anywhere;
    }
    .error {
      border-color: var(--color-error);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Notices {
  protected readonly notices = inject(NoticeService);
}
