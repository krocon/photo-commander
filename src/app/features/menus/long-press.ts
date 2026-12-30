import { DestroyRef, inject, Injectable } from '@angular/core';
import { SLOP } from '../viewer/gestures';
import { ContextMenuService } from './context-menu.service';

/** As long as iOS and Android wait (ms). */
export const LONG_PRESS_MS = 500;

/**
 * A finger that stays asks for the context menu (A45). Android sends `contextmenu` by itself,
 * Safari on an iPhone or iPad does not: then this service sends it, to the same element.
 */
@Injectable({ providedIn: 'root' })
export class LongPress {
  private readonly menus = inject(ContextMenuService);
  private readonly destroyRef = inject(DestroyRef);
  private timer: ReturnType<typeof setTimeout> | undefined;
  private at = { x: 0, y: 0 };
  /** The menu is open: what the browser makes of the same touch is not meant for the app. */
  private done = false;
  private own: Event | null = null;

  attach(doc: Document): void {
    const gone = new AbortController();
    this.destroyRef.onDestroy(() => {
      gone.abort();
      this.stop();
    });
    const options = { signal: gone.signal, capture: true };
    doc.addEventListener('pointerdown', (e) => this.down(e), options);
    doc.addEventListener('pointermove', (e) => this.move(e), options);
    doc.addEventListener('pointerup', () => this.stop(), options);
    doc.addEventListener('pointercancel', () => this.stop(), options);
    doc.addEventListener('contextmenu', (e) => this.contextMenu(e), options);
    doc.addEventListener('click', (e) => this.swallow(e), options);
  }

  private down(e: PointerEvent): void {
    this.stop();
    this.done = false;
    const target = e.target;
    // a second finger: zooming or swiping
    if (e.pointerType !== 'touch' || !e.isPrimary || !(target instanceof Element)) return;
    if (target.closest('[role="menu"]')) return;
    this.at = { x: e.clientX, y: e.clientY };
    this.timer = setTimeout(() => this.ask(target), LONG_PRESS_MS);
  }

  private move(e: PointerEvent): void {
    if (this.timer === undefined) return;
    if (Math.hypot(e.clientX - this.at.x, e.clientY - this.at.y) >= SLOP.touch) this.stop();
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private ask(target: Element): void {
    this.stop();
    this.own = new MouseEvent('contextmenu', {
      clientX: this.at.x,
      clientY: this.at.y,
      button: 2,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(this.own);
    this.done = this.menus.open() !== null;
  }

  private contextMenu(e: Event): void {
    if (e === this.own) return;
    this.stop();
    this.swallow(e);
  }

  private swallow(e: Event): void {
    if (!this.done) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}
