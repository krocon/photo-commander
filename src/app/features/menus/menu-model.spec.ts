import { setLanguage } from '../../core/i18n/i18n';
import { TestBed } from '@angular/core/testing';
import { fakes } from '../../../testing/setup';
import { actionDef, ACTIONS } from '../../core/actions/action-catalog';
import { ActionService } from '../../core/actions/action.service';
import { buildKeymap } from '../../core/actions/keymap';
import { Os } from '../../core/actions/platform';
import { ViewActions } from '../shell/view-actions';
import {
  ActionLookup,
  buildMenuModel,
  existsIn,
  isRadio,
  nativeChord,
  ResolvedAction,
  resolveMenu,
  toSpec,
} from './menu-model';

const idsOf = (os: Os) =>
  buildMenuModel(os).map((m) => m.items.flatMap((i) => (i.kind === 'action' ? [i.id] : [])));

/** Everything offered and enabled, with the shortcuts of the app. */
function look(os: Os, over: Partial<ActionLookup> = {}): ActionLookup {
  const { chords } = buildKeymap(os);
  return {
    label: (id) => actionDef(id)!.label,
    available: () => true,
    enabled: () => true,
    checked: () => undefined,
    chords: (id) => chords.get(id) ?? [],
    shortcut: (id) => chords.get(id)?.[0] ?? '',
    ...over,
  };
}

const actionsOf = (os: Os, over?: Partial<ActionLookup>) =>
  resolveMenu(buildMenuModel(os), look(os, over))
    .flatMap((m) => m.items)
    .filter((i): i is ResolvedAction => i.kind === 'action');

describe('menu model', () => {
  it('has the same menus on every OS; Quit, About and the settings are Rust’s on macOS', () => {
    for (const os of ['mac', 'other'] as const) {
      expect(buildMenuModel(os).map((m) => m.label)).toEqual([
        'File',
        'View',
        'Photos',
        'Go',
        'Help',
      ]);
    }
    const [mac, other] = [idsOf('mac').flat(), idsOf('other').flat()];
    expect(other.filter((id) => !mac.includes(id)).sort()).toEqual([
      'app.about',
      'app.exportSettings',
      'app.importSettings',
      'app.quit',
      'app.settings',
    ]);
    expect(idsOf('other')[0].at(-1)).toBe('app.quit');
    expect(mac.filter((id) => !other.includes(id))).toEqual([]);
  });

  it('names every action once, and only actions a desktop window has', () => {
    for (const os of ['mac', 'other'] as const) {
      const ids = idsOf(os).flat();
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) {
        expect(actionDef(id), id).toBeDefined();
        expect(existsIn(id, 'desktop', os), id).toBe(true);
      }
      // no separator at an edge or beside another one
      for (const m of buildMenuModel(os)) {
        const kinds = m.items.map((i) => (i.kind === 'separator' ? '|' : 'x')).join('');
        expect(kinds, m.label).toMatch(/^x+(\|x+)*$/);
      }
    }
  });

  it('gives the native menu only chords with Mod, and none a text field needs', () => {
    const withKeys = actionsOf('mac').filter((i) => i.accelerator);
    expect(Object.fromEntries(withKeys.map((i) => [i.id, i.accelerator]))).toEqual({
      'folder.pick': 'Mod+o',
      'photo.export': 'Mod+e',
      'photo.openExternal': 'Mod+Shift+o',
      'photo.reveal': 'Mod+Shift+r',
      'photo.copyPath': 'Mod+Shift+c',
      'view.fullscreen': 'Mod+Ctrl+f',
      'view.focusMode': 'Mod+Shift+h',
      'view.sidebar': 'Mod+\\',
      // `Mod++` comes first, but Rust cannot show it
      'view.tileLarger': 'Mod+=',
      'view.tileSmaller': 'Mod+-',
      'view.tileReset': 'Mod+0',
      'photos.filter': 'Mod+f',
      'folder.rescan': 'Mod+r',
      'app.shortcuts': 'Mod+/',
      'app.palette': 'Mod+k',
    });
    for (const chord of [
      ...['g', '/', '?', 'F11', 'Escape', 'Space', 'Backspace', 'ArrowUp', 'Alt+ArrowUp', 'Ctrl+f'],
      ...['Mod+ArrowLeft', 'Mod+Backspace', 'Mod+Enter', 'Mod+Space', 'Mod+Escape', 'Mod++'],
      ...['Mod+a', 'Mod+c', 'Mod+v', 'Mod+x', 'Mod+z', 'Mod+Shift+z'],
    ]) {
      expect(nativeChord([chord]), chord).toBeUndefined();
    }
    // somebody's own keymap: the first one that is possible
    expect(nativeChord(['x', 'Mod+c', 'Mod+Shift+x', 'Mod+j'])).toBe('Mod+Shift+x');
  });

  it('leaves the keys to the large view while it holds an action back', () => {
    const items = actionsOf('mac', { available: (id) => id !== 'view.tileReset' });
    expect(items.find((i) => i.id === 'view.tileReset')?.accelerator).toBeUndefined();
    expect(items.find((i) => i.id === 'view.tileReset')?.shortcut).toBe('Mod+0');
  });

  it('follows the states; the spec for Rust has no display text', () => {
    const menus = resolveMenu(
      buildMenuModel('mac'),
      look('mac', {
        enabled: (id) => id !== 'folder.pick',
        checked: (id) => (isRadio(id) ? id === 'photos.sort.name' : undefined),
      }),
    );
    const spec = toSpec(menus);
    expect(spec.menus[0].items[0]).toEqual({
      kind: 'action',
      id: 'folder.pick',
      label: 'Open folder…',
      accelerator: 'Mod+o',
      enabled: false,
    });
    expect(spec.menus[2].items).toContainEqual({
      kind: 'action',
      id: 'photos.sort.name',
      label: 'Sort by name',
      enabled: true,
      checked: true,
    });
    expect(JSON.stringify(spec)).not.toContain('shortcut"');
    expect(spec.system.edit).toBe('Edit');
    expect([spec.system.exportSettings, spec.system.importSettings]).toEqual([
      'Export Settings…',
      'Import Settings…',
    ]);
    setLanguage('de');
    expect(JSON.parse(JSON.stringify(toSpec(menus))).system.edit).toBe('Bearbeiten');
    expect(isRadio('photos.sort.desc')).toBe(false);
  });
});

describe('existsIn', () => {
  it('says the same as the actions that are registered', () => {
    for (const host of ['desktop', 'web'] as const) {
      for (const os of ['mac', 'other'] as const) {
        TestBed.resetTestingModule();
        fakes({ host, os });
        TestBed.inject(ViewActions).register();
        const expected = ACTIONS.filter(
          // the menu bar registers its own
          (a) => a.context === 'global' && a.id !== 'app.focusMenu' && existsIn(a.id, host, os),
        ).map((a) => a.id);
        expect(TestBed.inject(ActionService).registered().sort(), `${host} ${os}`).toEqual(
          expected.sort(),
        );
        expect(existsIn('app.focusMenu', host, os)).toBe(host === 'desktop' && os === 'other');
      }
    }
  });
});
