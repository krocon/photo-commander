import { DOCUMENT } from '@angular/common';
import { DestroyRef, inject, Injectable, signal } from '@angular/core';
import { call } from './backend/call';
import { HOST } from './backend/host';

/**
 * Full screen in both hosts: the window of the desktop app through Rust (no window permissions
 * for the page), in a browser the Fullscreen API. `active` stays right when the system or the
 * browser ends it (`Esc`, the green button).
 */
@Injectable({ providedIn: 'root' })
export class FullscreenService {
  private readonly desktop = inject(HOST) === 'desktop';
  private readonly doc = inject(DOCUMENT);
  private readonly state = signal(false);
  readonly active = this.state.asReadonly();
  /** An iPhone has no full screen for pages. */
  readonly supported = this.desktop || !!this.doc.fullscreenEnabled;

  constructor() {
    const view = this.doc.defaultView;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      if (!this.desktop) {
        this.state.set(this.doc.fullscreenElement !== null);
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => void this.ask('is_fullscreen'), 200);
    };
    const [target, event] = this.desktop ? [view, 'resize'] : [this.doc, 'fullscreenchange'];
    target?.addEventListener(event, changed);
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(timer);
      target?.removeEventListener(event, changed);
    });
  }

  toggle(): void {
    if (this.desktop) void this.ask('toggle_fullscreen');
    else if (this.doc.fullscreenElement) void this.doc.exitFullscreen().catch(() => undefined);
    else void this.doc.documentElement.requestFullscreen?.().catch(() => undefined);
  }

  exit(): void {
    if (this.active()) this.toggle();
  }

  private async ask(command: 'toggle_fullscreen' | 'is_fullscreen'): Promise<void> {
    try {
      this.state.set(await call<boolean>(command));
    } catch {
      // the window did not answer: the state stays what it was
    }
  }
}
