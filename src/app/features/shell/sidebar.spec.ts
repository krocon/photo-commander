import { TestBed } from '@angular/core/testing';
import { fakes, tick } from '../../../testing/setup';
import { ref } from '../../../testing/fixtures';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { LibraryStore } from '../library/library.store';
import { LayoutStore } from './layout.store';
import { Sidebar } from './sidebar';
import { ViewActions } from './view-actions';

async function setup(options: Parameters<typeof fakes>[0] = {}, narrow = false) {
  const api = fakes(options);
  api.library.state = {
    roots: [ref('/photos')],
    recent: options.host === 'desktop' ? [{ id: 'r1', name: 'Fotos', display: '/nas/Fotos' }] : [],
    canPick: options.host === 'desktop',
    capabilities: {
      writable: options.host === 'desktop',
      canPick: options.host === 'desktop',
      canExportToFolder: options.host === 'desktop',
    },
  };
  TestBed.inject(ViewActions).register();
  TestBed.inject(LayoutStore).narrow.set(narrow);
  await TestBed.inject(LibraryStore).init();
  const fixture = TestBed.createComponent(Sidebar);
  const el = fixture.nativeElement as HTMLElement;
  document.body.append(el);
  await tick();
  await fixture.whenStable();
  const splitter = () => el.querySelector<HTMLElement>('[role=separator]')!;
  const width = () => TestBed.inject(SettingsStore).get('layout.sidebarWidth');
  const key = async (k: string, shiftKey = false) => {
    const e = new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true });
    splitter().dispatchEvent(e);
    await fixture.whenStable();
    return e;
  };
  const pointer = async (type: string, clientX: number) => {
    splitter().dispatchEvent(new MouseEvent(type, { clientX, button: 0, bubbles: true }));
    await fixture.whenStable();
  };
  return { api, fixture, el, splitter, width, key, pointer };
}

describe('Sidebar', () => {
  it('the splitter moves with the arrow keys and tells its value', async () => {
    const { el, splitter, width, key } = await setup();
    expect(splitter().getAttribute('aria-valuenow')).toBe('240');
    expect(splitter().getAttribute('aria-orientation')).toBe('vertical');
    expect((await key('ArrowRight')).defaultPrevented).toBe(true);
    expect(width()).toBe(250);
    await key('ArrowLeft', true);
    expect(width()).toBe(200);
    expect(el.style.width).toBe('200px');
    await key('ArrowLeft', true);
    expect(width()).toBe(180);
    await key('End');
    expect([width(), splitter().getAttribute('aria-valuenow')]).toEqual([480, '480']);
    expect((await key('b')).defaultPrevented).toBe(false);
  });

  it('dragging writes the setting at the end, a double click brings the default back', async () => {
    const { el, splitter, width, pointer, fixture } = await setup();
    await pointer('pointerdown', 240);
    await pointer('pointermove', 300);
    expect([el.style.width, width()]).toEqual(['300px', 240]);
    await pointer('pointermove', 9000);
    expect(el.style.width).toBe('480px');
    await pointer('pointermove', 320);
    await pointer('pointerup', 320);
    expect(width()).toBe(320);
    // the pointer is up: moving over it changes nothing
    await pointer('pointermove', 400);
    expect(el.style.width).toBe('320px');
    splitter().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await fixture.whenStable();
    expect(width()).toBe(240);
  });

  it('a drag the system ends leaves the width alone', async () => {
    const { el, width, pointer } = await setup();
    await pointer('pointerdown', 240);
    await pointer('pointermove', 300);
    await pointer('pointercancel', 300);
    expect([el.style.width, width()]).toEqual(['240px', 240]);
  });

  it('opens a folder: with the dialog of the system, or one used before', async () => {
    const { api, el, fixture } = await setup({ host: 'desktop' });
    el.querySelector<HTMLElement>('.open')!.click();
    await fixture.whenStable();
    expect(api.library.calls).toContain('pick');
    el.querySelector<HTMLElement>('app-popup-menu button')!.click();
    await fixture.whenStable();
    const entry = el.querySelector<HTMLElement>('[role=menuitem]')!;
    expect(entry.textContent).toContain('Fotos');
    expect(entry.textContent).toContain('/nas/Fotos');
    entry.click();
    expect(api.library.calls).toContain('recent r1');
  });

  it('a browser gets the folder picker and no list', async () => {
    const { el } = await setup();
    expect(el.querySelector('app-popup-menu')).toBeNull();
    el.querySelector<HTMLElement>('.open')!.click();
    await tick();
    expect(TestBed.inject(DialogService).open()).toBe('folderPicker');
  });

  it('over the grid it takes the keyboard and has no splitter', async () => {
    const { splitter } = await setup({}, true);
    expect(splitter()).toBeNull();
    expect(document.activeElement?.getAttribute('role')).toBe('treeitem');
  });
});
