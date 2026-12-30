import { computed, effect, inject, Injectable, Injector, signal, untracked } from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { MenuApi, MenuSpec } from '../../core/menu/menu-api';
import { DialogService } from '../../shared/dialog/dialog.service';
import { buildMenuModel, ResolvedMenu, resolveMenu, toSpec } from './menu-model';

/** Pause before the native menu is built again after a change. */
export const NATIVE_DEBOUNCE_MS = 150;

/**
 * The menus of the desktop window: on macOS the native menu bar, on Windows and Linux the HTML
 * one (`MenuBar`). A browser has its own. From comic-commander-tauri `menu.service.ts`.
 */
@Injectable({ providedIn: 'root' })
export class MenuService {
  private readonly actions = inject(ActionService);
  private readonly api = inject(MenuApi);
  private readonly dialogs = inject(DialogService);
  private readonly injector = inject(Injector);
  private started = false;

  /** A menu bar of our own: desktop windows on Windows and Linux; macOS has the native one. */
  readonly htmlBar = this.actions.host === 'desktop' && this.actions.os !== 'mac';

  readonly menus = computed<ResolvedMenu[]>(() => {
    const { actions } = this;
    return resolveMenu(buildMenuModel(actions.os), {
      label: (id) => actions.def(id)?.label ?? id,
      available: (id) => actions.available(id),
      enabled: (id) => actions.enabled(id),
      checked: (id) => actions.checked(id),
      chords: (id) => actions.chords(id),
      shortcut: (id) => actions.shortcut(id),
    });
  });

  /** Native menu (macOS desktop) and its clicks; call once at start. */
  start(): void {
    if (this.started || this.actions.host !== 'desktop' || this.actions.os !== 'mac') return;
    this.started = true;
    const clicks = signal(0);
    this.api
      .onAction((id) => {
        // the system toggles a check item itself: the menu is sent again, changed or not
        clicks.update((n) => n + 1);
        // a dialog owns the app; quitting always works
        if (this.dialogs.open() === null || id === 'app.quit') this.actions.run(id);
      })
      .catch((e) => console.warn('menu', e));

    // equal by value: a running scan touches the states all the time without changing them
    const spec = computed<MenuSpec>(() => toSpec(this.menus()), {
      equal: (x, y) => JSON.stringify(x) === JSON.stringify(y),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    effect(
      () => {
        clicks();
        const next = spec();
        untracked(() => {
          clearTimeout(timer);
          timer = setTimeout(
            () => void this.api.setAppMenu(next).catch((e) => console.warn('menu', e)),
            NATIVE_DEBOUNCE_MS,
          );
        });
      },
      { injector: this.injector },
    );
  }
}
