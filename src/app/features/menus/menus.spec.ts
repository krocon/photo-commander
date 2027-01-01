import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { catalogProblems } from '../../../testing/catalog-check';
import { fakes, tick } from '../../../testing/setup';
import { ActionService } from '../../core/actions/action.service';
import { Os } from '../../core/actions/platform';
import { Host } from '../../core/backend/host';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { ViewActions } from '../shell/view-actions';
import { ViewerStore } from '../viewer/viewer.store';
import { CommandPalette } from './command-palette';
import { MenuBar } from './menu-bar';
import { MenuService, NATIVE_DEBOUNCE_MS } from './menu.service';

const mounted: HTMLElement[] = [];
afterEach(() => mounted.splice(0).forEach((el) => el.remove()));

function mount<T>(fixture: ComponentFixture<T>): HTMLElement {
  const el = fixture.nativeElement as HTMLElement;
  document.body.append(el);
  mounted.push(el);
  return el;
}

function outside(): HTMLButtonElement {
  const button = document.createElement('button');
  document.body.append(button);
  mounted.push(button);
  button.focus();
  return button;
}

function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  document.activeElement!.dispatchEvent(e);
  return e;
}

const focused = () => document.activeElement?.textContent?.trim() ?? '';

function setup(host: Host = 'desktop', os: Os = 'other') {
  const api = fakes({ host, os });
  TestBed.inject(ViewActions).register();
  const actions = TestBed.inject(ActionService);
  const ran: string[] = [];
  /** In front of the real handler: only noted. */
  const spy = (id: string, extra: { enabled?: () => boolean; checked?: () => boolean } = {}) =>
    actions.register(id, { run: () => ran.push(id), ...extra });
  return { ...api, actions, ran, spy, dialogs: TestBed.inject(DialogService) };
}

describe('MenuService', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const settle = () => {
    TestBed.tick();
    vi.advanceTimersByTime(NATIVE_DEBOUNCE_MS);
  };

  function start() {
    const all = setup('desktop', 'mac');
    TestBed.inject(MenuService).start();
    settle();
    return { ...all, settings: TestBed.inject(SettingsStore) };
  }

  it('draws its own bar only in a desktop window outside macOS', () => {
    for (const [host, os, bar] of [
      ['desktop', 'other', true],
      ['desktop', 'mac', false],
      ['web', 'other', false],
      ['web', 'mac', false],
    ] as const) {
      TestBed.resetTestingModule();
      const { menu } = setup(host, os);
      const service = TestBed.inject(MenuService);
      expect(service.htmlBar, `${host} ${os}`).toBe(bar);
      service.start();
      settle();
      expect(menu.specs.length, `${host} ${os}`).toBe(host === 'desktop' && os === 'mac' ? 1 : 0);
    }
  });

  it('sends the native menu once after several changes, and only when something changed', () => {
    const { menu, settings, spy } = start();
    expect(menu.specs).toHaveLength(1);
    settings.set('grid.names', false);
    TestBed.tick();
    vi.advanceTimersByTime(NATIVE_DEBOUNCE_MS - 1);
    settings.set('grid.badges', false);
    TestBed.tick();
    vi.advanceTimersByTime(NATIVE_DEBOUNCE_MS - 1);
    expect(menu.specs).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(menu.specs).toHaveLength(2);
    expect(JSON.stringify(menu.specs[1])).toContain(
      '"id":"view.names","label":"File names","enabled":true,"checked":false',
    );

    const busy = signal(0);
    spy('folder.rescan', { enabled: () => busy() >= 0 });
    settle();
    const before = menu.specs.length;
    busy.set(1);
    settle();
    expect(menu.specs).toHaveLength(before);
  });

  it('speaks the language of the settings', () => {
    const { menu, settings } = start();
    settings.set('general.language', 'de');
    settle();
    expect(menu.specs.at(-1)!.menus.map((m) => m.label)).toEqual([
      'Datei',
      'Ansicht',
      'Fotos',
      'Gehe zu',
      'Hilfe',
    ]);
  });

  it('runs a click and sends the menu again, also when nothing changed', () => {
    const { menu, ran, spy } = start();
    spy('view.grid', { checked: () => true });
    settle();
    const before = menu.specs.length;
    menu.click('view.grid');
    settle();
    expect(ran).toEqual(['view.grid']);
    // the system took the check mark away
    expect(menu.specs).toHaveLength(before + 1);
    expect(menu.specs.at(-1)).toEqual(menu.specs.at(-2));
  });

  it('ignores clicks while a dialog is open, but quits', () => {
    const { menu, ran, spy, dialogs } = start();
    spy('folder.rescan');
    dialogs.show('about');
    menu.click('folder.rescan');
    menu.click('app.settings');
    expect(ran).toEqual([]);
    expect(dialogs.open()).toBe('about');
    menu.click('app.quit');
    expect(menu.quits).toBe(1);
  });
});

describe('MenuBar', () => {
  async function render() {
    const all = setup();
    const before = outside();
    const fixture = TestBed.createComponent(MenuBar);
    const el = mount(fixture);
    await fixture.whenStable();
    const tops = [...el.querySelectorAll<HTMLElement>('.top > button')];
    const item = (name: string) =>
      [...el.querySelectorAll<HTMLElement>('.menu [tabindex]')].find((i) =>
        i.textContent!.includes(name),
      )!;
    const menu = () => el.querySelector('[role=menu]');
    return { ...all, before, fixture, el, tops, item, menu };
  }

  it('F10 enters, the arrows move and open, Esc goes back step by step', async () => {
    const { actions, fixture, tops, menu, before } = await render();
    expect(actions.chords('app.focusMenu')).toEqual(['F10']);
    actions.run('app.focusMenu');
    expect(document.activeElement).toBe(tops[0]);
    press('ArrowLeft');
    expect(focused()).toBe('Help');
    press('ArrowRight');
    press('ArrowRight');
    expect(focused()).toBe('View');
    await fixture.whenStable();
    expect(tops.map((b) => b.tabIndex)).toEqual([-1, 0, -1, -1, -1]);

    press('ArrowDown');
    await fixture.whenStable();
    expect(menu()?.getAttribute('aria-labelledby')).toBe(tops[1].id);
    expect(tops[1].getAttribute('aria-expanded')).toBe('true');
    expect(focused()).toContain('Grid');
    press('ArrowUp');
    expect(focused()).toContain('Subfolder tiles');
    press('Home');
    expect(focused()).toContain('Grid');
    press('End');
    press('ArrowDown');
    expect(focused()).toContain('Grid');

    press('ArrowRight');
    await fixture.whenStable();
    expect(menu()?.getAttribute('aria-labelledby')).toBe(tops[2].id);
    expect(focused()).toContain('Search');

    expect(press('Escape').defaultPrevented).toBe(true);
    await fixture.whenStable();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(tops[2]);
    press('Escape');
    expect(document.activeElement).toBe(before);
  });

  it('chooses with Enter where the focus was before; a disabled item does nothing', async () => {
    const { actions, fixture, spy, before, item, menu, ran } = await render();
    const where: unknown[] = [];
    actions.register('folder.pick', { run: () => where.push(document.activeElement) });
    spy('photo.copyPath', { enabled: () => false });
    actions.run('app.focusMenu');
    press('Enter');
    await fixture.whenStable();
    expect(focused()).toContain('Open folder…');
    expect(focused()).toContain('Ctrl+O');
    item('Copy path').focus();
    expect(item('Copy path').getAttribute('aria-disabled')).toBe('true');
    press('Enter');
    expect(ran).toEqual([]);
    expect(menu()).not.toBeNull();
    press('Home');
    press('Enter');
    await fixture.whenStable();
    expect(where).toEqual([before]);
    expect(menu()).toBeNull();
  });

  it('gives the focus back after the mouse, too', async () => {
    const { fixture, tops, item, before, ran, spy } = await render();
    spy('view.sidebar');
    // what a browser does: the button gets the focus before it is a click
    tops[1].focus();
    tops[1].click();
    await fixture.whenStable();
    item('Folder sidebar').click();
    expect(ran).toEqual(['view.sidebar']);
    expect(document.activeElement).toBe(before);

    tops[0].click();
    await fixture.whenStable();
    tops[1].dispatchEvent(new Event('pointerenter'));
    await fixture.whenStable();
    expect(tops[1].getAttribute('aria-expanded')).toBe('true');
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await fixture.whenStable();
    expect(tops[1].getAttribute('aria-expanded')).toBe('false');
  });

  it('shows states as check boxes and radio items', async () => {
    const { fixture, tops, el } = await render();
    tops[2].click();
    await fixture.whenStable();
    const states = [...el.querySelectorAll('.menu [aria-checked]')].map(
      (i) => `${i.getAttribute('role')} ${i.getAttribute('aria-checked')}`,
    );
    expect(states).toEqual([
      'menuitemcheckbox false',
      'menuitemcheckbox false',
      'menuitemradio true',
      ...Array(4).fill('menuitemradio false'),
      'menuitemcheckbox false',
      'menuitemradio true',
      ...Array(3).fill('menuitemradio false'),
    ]);
  });

  it('cannot be entered behind the large view', async () => {
    const { actions } = await render();
    expect(actions.enabled('app.focusMenu')).toBe(true);
    Object.assign(TestBed.inject(ViewerStore), { open: () => true });
    expect(actions.enabled('app.focusMenu')).toBe(false);
  });
});

describe('CommandPalette', () => {
  async function open() {
    const all = setup();
    const before = outside();
    const show = async () => {
      all.dialogs.show('palette');
      const fixture = TestBed.createComponent(CommandPalette);
      const el = mount(fixture);
      await fixture.whenStable();
      const input = el.querySelector('input')!;
      const labels = () =>
        [...el.querySelectorAll('[role=option] .label')].map((o) => o.textContent!.trim());
      const search = async (text: string) => {
        input.value = text;
        input.dispatchEvent(new Event('input'));
        await fixture.whenStable();
        return labels();
      };
      return { fixture, el, input, labels, search };
    };
    return { ...all, before, show };
  }

  it('lists what can be done now, with groups, states and shortcuts', async () => {
    const { actions, show } = await open();
    const { el, input, labels } = await show();
    expect(document.activeElement).toBe(input);
    const expected = actions
      .registered()
      .filter((id) => actions.def(id)!.palette !== false && actions.enabled(id))
      .map((id) => actions.def(id)!.label);
    expect(labels()).toEqual(expected.sort(new Intl.Collator('en').compare));
    // no photo, no folder above
    expect(labels()).not.toContain('Copy path');
    expect(labels()).not.toContain('Up one folder');
    expect(labels()).not.toContain('Command palette…');
    const names = [...el.querySelectorAll('[role=option]')].find((o) =>
      o.textContent!.includes('Folder sidebar'),
    )!;
    expect(names.getAttribute('aria-checked')).toBe('true');
    expect(names.querySelector('.group')?.textContent).toBe('View');
    expect(names.querySelector('kbd')?.textContent).toBe('B');
  });

  it('leaves out what the gate holds back', async () => {
    const { actions, show } = await open();
    actions.setGate((def) => def.group === 'app');
    const { labels } = await show();
    expect(labels()).toEqual([
      'About Photo Commander',
      'Export settings…',
      'Import settings…',
      'Keyboard shortcuts…',
      'Quit',
      'Settings…',
    ]);
  });

  it('finds words of the label and the group, in both languages', async () => {
    const { show } = await open();
    const { search, input, el } = await show();
    expect(await search('SORT  size')).toEqual(['Sort by file size']);
    expect(await search('photos descending')).toEqual(['Descending order']);
    expect(await search('dateigrösse')).toEqual([]);
    expect(await search('dateigröße')).toEqual(['Sort by file size']);
    expect(await search('dateigröße'.normalize('NFD'))).toEqual(['Sort by file size']);
    expect(el.querySelector('[role=status]')?.textContent).toBe('');
    expect(await search('zzz')).toEqual([]);
    expect(el.querySelector('[role=status]')?.textContent).toBe('No command matches.');
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
    press('Enter');
  });

  it('runs the chosen action after closing, when the focus is back', async () => {
    const { actions, show, before, dialogs } = await open();
    const seen: unknown[] = [];
    actions.register('photos.sort.size', {
      run: () => seen.push(document.activeElement, dialogs.open()),
    });
    const { search, fixture, input, el, labels } = await show();
    await search('sort');
    const active = () => el.querySelector(`#${input.getAttribute('aria-activedescendant')}`)!;
    // found by its German label only: behind the others
    expect(labels().at(-1)).toBe('Descending order');
    expect(active().textContent).toContain('Sort by date modified');
    press('ArrowUp');
    await fixture.whenStable();
    expect(active().getAttribute('aria-selected')).toBe('true');
    expect(active().textContent).toContain('Descending order');
    press('ArrowUp');
    press('ArrowUp');
    press('ArrowUp');
    await fixture.whenStable();
    expect(active().textContent).toContain('Sort by file size');
    press('Enter', { isComposing: true });
    expect(dialogs.open()).toBe('palette');
    press('Enter');
    expect(seen).toEqual([]);
    fixture.destroy();
    await tick(5);
    expect(seen).toEqual([before, null]);

    // next time it comes first
    const again = await show();
    expect(again.labels()[0]).toBe('Sort by file size');
  });
});

it('has all texts in German', () => {
  expect(catalogProblems()).toEqual([]);
});
