import { forwardRef, Injectable } from '@angular/core';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { call } from '../backend/call';

/** The native menu (macOS) – mirror of Rust `app_menu::MenuSpec`. */
export type MenuItemSpec =
  | {
      kind: 'action';
      id: string;
      label: string;
      accelerator?: string;
      enabled: boolean;
      checked?: boolean;
    }
  | { kind: 'separator' }
  | { kind: 'submenu'; label: string; items: MenuItemSpec[] };

export interface MenuSpec {
  menus: { label: string; items: MenuItemSpec[] }[];
  /** The App, Edit and Window menus, which Rust builds. */
  system: SystemLabels;
}

export type SystemLabels = Readonly<
  Record<
    | 'about'
    | 'settings'
    | 'exportSettings'
    | 'importSettings'
    | 'services'
    | 'hide'
    | 'hideOthers'
    | 'showAll'
    | 'quit'
    | 'edit'
    | 'undo'
    | 'redo'
    | 'cut'
    | 'copy'
    | 'paste'
    | 'selectAll'
    | 'window'
    | 'minimize'
    | 'maximize'
    | 'closeWindow',
    string
  >
>;

/**
 * Facade of the menu commands of the desktop app; listens to the backend event `menu-action`.
 * In a browser there is no native menu and nothing to quit – nobody calls these there.
 */
@Injectable({ providedIn: 'root', useClass: forwardRef(() => BackendMenuApi) })
export abstract class MenuApi {
  abstract setAppMenu(spec: MenuSpec): Promise<void>;
  /** A click in the native menu. */
  abstract onAction(fn: (id: string) => void): Promise<() => void>;
  abstract quit(): Promise<void>;
}

@Injectable({ providedIn: 'root' })
export class BackendMenuApi extends MenuApi {
  setAppMenu(spec: MenuSpec): Promise<void> {
    return call<void>('set_app_menu', { spec });
  }

  async onAction(fn: (id: string) => void): Promise<() => void> {
    if (!isTauri()) return () => undefined;
    return listen<{ id: string }>('menu-action', (e) => fn(e.payload.id));
  }

  quit(): Promise<void> {
    return call<void>('quit_app');
  }
}

export interface KeymapOverrides {
  /** Action id → shortcuts, `[]` = none. */
  bindings: Record<string, string[]>;
  /** The file is there but cannot be used (Rust `config_file::ConfigWarning`). */
  warning: { code: string; file: string } | null;
}

/** Facade of `keymap.json`. */
@Injectable({ providedIn: 'root', useClass: forwardRef(() => BackendKeymapApi) })
export abstract class KeymapApi {
  abstract loadOverrides(): Promise<KeymapOverrides>;
  /** Desktop: replaces the file (import of settings, A42). A server has no command for this. */
  abstract saveOverrides(bindings: Readonly<Record<string, string[]>>): Promise<void>;
}

@Injectable({ providedIn: 'root' })
export class BackendKeymapApi extends KeymapApi {
  loadOverrides(): Promise<KeymapOverrides> {
    return call<KeymapOverrides>('load_keymap_overrides');
  }

  saveOverrides(bindings: Readonly<Record<string, string[]>>): Promise<void> {
    return call<void>('save_keymap_overrides', { bindings });
  }
}
