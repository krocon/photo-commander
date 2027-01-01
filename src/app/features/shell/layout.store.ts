import { DOCUMENT } from '@angular/common';
import { computed, inject, Injectable, signal } from '@angular/core';
import { SCHEMA } from '../../core/settings/settings.models';
import { SettingsStore } from '../../core/settings/settings.store';

export type Panel = 'sidebar' | 'inspector';

/** Below this width the panels lie over the grid instead of beside it (design 001 §5). */
export const NARROW = '(max-width: 899px)';

/**
 * Which panels are there. In a wide window that is a setting; in a narrow one a panel lies over
 * the grid until it is closed. The focus mode (`H`) hides everything and is not remembered.
 */
@Injectable({ providedIn: 'root' })
export class LayoutStore {
  private readonly settings = inject(SettingsStore);

  readonly narrow = signal(false);
  /** The panel over the grid in a narrow window. */
  readonly overlay = signal<Panel | null>(null);
  readonly focusMode = signal(false);

  readonly sidebar = computed(() => this.visible('sidebar'));
  readonly inspector = computed(() => this.visible('inspector'));
  readonly sidebarWidth = computed(() => this.settings.values()['layout.sidebarWidth']);
  readonly inspectorWidth = computed(() => this.settings.values()['layout.inspectorWidth']);
  readonly inspectorHistogram = computed(() => this.settings.values()['layout.inspectorHistogram']);

  /** Bumped when the search field, or the grid, should get the keyboard. */
  readonly searchRequests = signal(0);
  readonly gridRequests = signal(0);

  constructor() {
    const query = inject(DOCUMENT).defaultView?.matchMedia?.(NARROW);
    if (!query) return;
    this.narrow.set(query.matches);
    query.addEventListener('change', (e) => {
      this.narrow.set(e.matches);
      this.overlay.set(null);
    });
  }

  toggle(panel: Panel): void {
    // a panel somebody asks for is shown, whatever was hidden before
    const show = !this.visible(panel);
    this.focusMode.set(false);
    if (this.narrow()) this.overlay.set(show ? panel : null);
    else this.settings.set(`layout.${panel}`, show);
  }

  show(panel: Panel): void {
    this.focusMode.set(false);
    if (this.narrow()) this.overlay.set(panel);
    else this.settings.set(`layout.${panel}`, true);
  }

  hide(panel: Panel): void {
    if (this.narrow()) {
      if (this.overlay() === panel) this.overlay.set(null);
    } else {
      this.settings.set(`layout.${panel}`, false);
    }
  }

  toggleFocusMode(): void {
    this.focusMode.update((on) => !on);
    this.overlay.set(null);
  }

  /** The search field lies in the toolbar, which the focus mode hides. */
  focusSearch(): void {
    this.focusMode.set(false);
    this.searchRequests.update((n) => n + 1);
  }

  focusGrid(): void {
    this.gridRequests.update((n) => n + 1);
  }

  closeOverlay(): void {
    this.overlay.set(null);
  }

  setSidebarWidth(px: number): void {
    const spec = SCHEMA['layout.sidebarWidth'] as { min: number; max: number };
    this.settings.set(
      'layout.sidebarWidth',
      Math.round(Math.min(spec.max, Math.max(spec.min, px))),
    );
  }

  setInspectorWidth(px: number): void {
    const spec = SCHEMA['layout.inspectorWidth'] as { min: number; max: number };
    this.settings.set(
      'layout.inspectorWidth',
      Math.round(Math.min(spec.max, Math.max(spec.min, px))),
    );
  }

  toggleInspectorHistogram(): void {
    this.settings.set('layout.inspectorHistogram', !this.inspectorHistogram());
  }

  private visible(panel: Panel): boolean {
    if (this.focusMode()) return false;
    return this.narrow() ? this.overlay() === panel : this.settings.values()[`layout.${panel}`];
  }
}
