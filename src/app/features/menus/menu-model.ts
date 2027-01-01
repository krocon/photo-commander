import { Os } from '../../core/actions/platform';
import { Host } from '../../core/backend/host';
import { MenuItemSpec, MenuSpec } from '../../core/menu/menu-api';
import { MENUS_TEXTS } from './menus-texts';

/**
 * One model for the native menu (macOS) and the HTML menu bar (Windows, Linux). Pure. From
 * comic-commander-tauri `features/menus/menu-model.ts`.
 */
export type MenuNode = { kind: 'action'; id: string; label?: string } | { kind: 'separator' };

export interface TopMenuNode {
  label: string;
  items: MenuNode[];
}

const a = (id: string, label?: string): MenuNode => ({ kind: 'action', id, label });
const sep: MenuNode = { kind: 'separator' };

/** `os` of a desktop window: a browser has no menu bar, so "Download" (browser only) is not here. */
export function buildMenuModel(os: Os): TopMenuNode[] {
  const t = MENUS_TEXTS;
  // Rust puts the app menu (About, settings, Quit), Edit and Window around these on macOS
  const own = os === 'other';
  return [
    {
      label: t.file,
      items: [
        a('folder.pick'),
        sep,
        a('photo.export'),
        sep,
        a('photo.openExternal'),
        a('photo.reveal'),
        a('photo.copyPath'),
        ...(own ? [sep, a('app.quit')] : []),
      ],
    },
    {
      label: t.view,
      items: [
        a('view.grid'),
        a('view.loupe'),
        sep,
        a('view.fullscreen'),
        a('view.focusMode'),
        a('view.sidebar'),
        a('view.inspector'),
        sep,
        a('view.tileLarger'),
        a('view.tileSmaller'),
        a('view.tileReset'),
        sep,
        a('view.justified'),
        // the label of the action names both states, a check mark needs one
        a('view.fit', t.fillTiles),
        a('view.names'),
        a('view.badges'),
        a('grid.stackVariants'),
        a('view.folders'),
      ],
    },
    {
      label: t.photos,
      items: [
        a('photos.filter'),
        sep,
        a('photos.analyzeEyes'),
        a('photos.compareSelected'),
        sep,
        a('photos.sort.name'),
        a('photos.sort.taken'),
        a('photos.sort.modified'),
        a('photos.sort.size'),
        a('photos.sort.rating'),
        sep,
        a('photos.sort.desc'),
        sep,
        a('photos.format.all'),
        a('photos.format.jpeg'),
        a('photos.format.raw'),
        a('photos.format.other'),
      ],
    },
    {
      label: t.go,
      items: [
        a('folder.up'),
        a('folder.back'),
        a('folder.forward'),
        sep,
        a('folder.toggleRecursive'),
        a('folder.rescan'),
      ],
    },
    {
      label: t.help,
      items: [
        a('app.shortcuts'),
        a('app.palette'),
        ...(own
          ? [
              sep,
              a('app.settings'),
              a('app.exportSettings'),
              a('app.importSettings'),
              sep,
              a('app.about'),
            ]
          : []),
      ],
    },
  ];
}

/** What the menus ask about an action. */
export interface ActionLookup {
  label(id: string): string;
  /** Offered now (registered, and not held back by the large view). */
  available(id: string): boolean;
  enabled(id: string): boolean;
  checked(id: string): boolean | undefined;
  /** All chords, canonical. */
  chords(id: string): readonly string[];
  /** The first chord as the OS shows it, `''` = none. */
  shortcut(id: string): string;
}

export type ResolvedAction = Extract<MenuItemSpec, { kind: 'action' }> & { shortcut: string };
/** The native item plus the shortcut text for the HTML bar. */
export type ResolvedItem = ResolvedAction | { kind: 'separator' };

export interface ResolvedMenu {
  label: string;
  items: ResolvedItem[];
}

export function resolveMenu(model: readonly TopMenuNode[], look: ActionLookup): ResolvedMenu[] {
  return model.map((m) => ({
    label: m.label,
    items: m.items.map((n): ResolvedItem => {
      if (n.kind === 'separator') return n;
      const checked = look.checked(n.id);
      // held back by the large view: there its keys belong to other actions (`Mod+0`, `Mod+-`)
      const accelerator = look.available(n.id) ? nativeChord(look.chords(n.id)) : undefined;
      return {
        kind: 'action',
        id: n.id,
        label: n.label ?? look.label(n.id),
        enabled: look.enabled(n.id),
        ...(checked === undefined ? {} : { checked }),
        ...(accelerator ? { accelerator } : {}),
        shortcut: look.shortcut(n.id),
      };
    }),
  }));
}

/** Copy, cut, paste, select all, undo and redo belong to the text fields. */
const EDITING = /^Mod\+([acvxz]|Shift\+z)$/;
/** `Mod` and a key Rust can show (`app_menu::accelerator`). */
const NATIVE = /^Mod\+(Ctrl\+)?(Alt\+)?(Shift\+)?([a-z0-9,.\-=[\]/;'`\\]|F\d{1,2})$/;

/**
 * The chord for the native menu. The menu takes its keys before the page sees them, wherever the
 * focus is – so no plain keys, arrows, Escape or Space, and nothing a text field needs.
 */
export function nativeChord(chords: readonly string[]): string | undefined {
  return chords.find((c) => NATIVE.test(c) && !EDITING.test(c));
}

/** What Rust gets. */
export function toSpec(menus: readonly ResolvedMenu[]): MenuSpec {
  return {
    menus: menus.map((m) => ({
      label: m.label,
      items: m.items.map((i): MenuItemSpec => {
        if (i.kind === 'separator') return i;
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { shortcut, ...item } = i;
        return item;
      }),
    })),
    // a plain object in the language of now: it is compared and sent as JSON
    system: { ...MENUS_TEXTS.system },
  };
}

/** Items that exclude each other. */
export function isRadio(id: string): boolean {
  return (
    id === 'view.grid' ||
    id === 'view.loupe' ||
    id.startsWith('photos.format.') ||
    (id.startsWith('photos.sort.') && id !== 'photos.sort.desc')
  );
}

const DESKTOP_ONLY = new Set(['photo.reveal', 'photo.openExternal', 'app.quit']);
const WEB_ONLY = new Set(['photo.download']);

/**
 * Whether the action exists here at all. `ActionService` cannot tell: the tree and the large view
 * register theirs only while they are on the screen. A spec compares this with `ViewActions`.
 */
export function existsIn(id: string, host: Host, os: Os): boolean {
  if (id === 'app.focusMenu') return host === 'desktop' && os !== 'mac';
  return !(host === 'web' ? DESKTOP_ONLY : WEB_ONLY).has(id);
}
