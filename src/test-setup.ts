import { afterEach, beforeEach } from 'vitest';
import { setLanguage } from './app/core/i18n/i18n';

/**
 * Vitest setup (jsdom): what the GuiExpert Table needs and jsdom lacks,
 * and a clean slate for what outlives a test: `localStorage` – in jsdom the app is
 * a browser, so the settings of the device live there – and the language of the catalogs.
 * Only for tests – never imported by app code.
 */
beforeEach(() => {
  try {
    globalThis.localStorage?.clear();
  } catch {
    // no storage in this environment
  }
});
afterEach(() => setLanguage('en'));

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe = (): void => undefined;
    unobserve = (): void => undefined;
    disconnect = (): void => undefined;
  } as unknown as typeof ResizeObserver;
}

if (typeof Element.prototype.scrollTo !== 'function') {
  Element.prototype.scrollTo = function (this: Element, x?: ScrollToOptions | number, y?: number) {
    this.scrollLeft = typeof x === 'object' ? (x.left ?? this.scrollLeft) : (x ?? 0);
    this.scrollTop = typeof x === 'object' ? (x.top ?? this.scrollTop) : (y ?? 0);
  } as Element['scrollTo'];
}

// the table empties its areas with it; without it old rows stay in the document
if (!('innerText' in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent;
    },
    set(this: HTMLElement, text: string) {
      this.textContent = text;
    },
  });
}
