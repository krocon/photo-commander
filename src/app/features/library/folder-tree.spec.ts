import { TestBed } from '@angular/core/testing';
import { fakes, openWith, tick } from '../../../testing/setup';
import { folder, listing, photos, ref } from '../../../testing/fixtures';
import { ActionContext } from '../../core/actions/action-catalog';
import { KeyboardDispatcher } from '../../core/actions/keyboard-dispatcher';
import { NoticeService } from '../../shared/notices';
import { ContextMenuService } from '../menus/context-menu.service';
import { LayoutStore } from '../shell/layout.store';
import { FolderTree } from './folder-tree';
import { treeRows } from './folder-tree.store';
import { LibraryStore } from './library.store';

async function setup(prepare?: (api: ReturnType<typeof fakes>) => void) {
  const api = fakes();
  prepare?.(api);
  const library = TestBed.inject(LibraryStore);
  const dispatcher = TestBed.inject(KeyboardDispatcher);
  dispatcher.setContextProvider((target): ActionContext[] =>
    target?.closest('[role="tree"]') ? ['tree', 'global'] : ['global'],
  );
  const mount = async () => {
    const fixture = TestBed.createComponent(FolderTree);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    el.addEventListener('keydown', (e) => dispatcher.handle(e));
    await settle();
    return { fixture, el };
  };
  const settle = async () => {
    await tick();
    await tick();
    TestBed.tick();
  };
  await library.init();
  const { fixture, el } = await mount();
  const items = () => [...el.querySelectorAll<HTMLElement>('[role=treeitem]')];
  const item = (name: string) =>
    items().find((i) => i.querySelector('.name')?.textContent === name)!;
  const names = () => items().map((i) => i.querySelector('.name')?.textContent);
  const focused = () => document.activeElement?.querySelector('.name')?.textContent;
  const key = async (k: string) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(e);
    await settle();
    return e;
  };
  return { api, library, fixture, el, mount, settle, items, item, names, focused, key };
}

describe('FolderTree', () => {
  it('shows the start folder with its subfolders and reads nothing below them', async () => {
    const { api, names, item, items } = await setup();
    expect(names()).toEqual(['photos', '2024', '2025']);
    expect(api.library.calls.filter((c) => c.startsWith('list'))).toEqual(['list /photos']);
    // unread: an arrow until it is known that there is nothing in it
    expect(item('2024').getAttribute('aria-expanded')).toBe('false');
    expect(item('photos').getAttribute('aria-selected')).toBe('true');
    const { ariaLevel, ariaPosInSet, ariaSetSize } = {
      ariaLevel: item('2025').getAttribute('aria-level'),
      ariaPosInSet: item('2025').getAttribute('aria-posinset'),
      ariaSetSize: item('2025').getAttribute('aria-setsize'),
    };
    expect([ariaLevel, ariaPosInSet, ariaSetSize]).toEqual(['2', '2', '2']);
    expect(items().filter((i) => i.tabIndex === 0)).toHaveLength(1);
  });

  it('shows numbers where they are known (E4)', async () => {
    const { item } = await setup();
    expect(item('2024').getAttribute('aria-label')).toBe('2024, 42 photos');
    expect(item('2024').querySelector('.count')?.textContent).toBe('42');
    expect(item('photos').querySelector('.count')).toBeNull();
    expect(item('photos').getAttribute('aria-label')).toBe('photos');
  });

  it('moves, opens and closes with the keys; the focus follows the one tab stop', async () => {
    const { api, item, items, names, focused, key } = await setup();
    items()[0].focus();
    await key('ArrowDown');
    await key('ArrowDown');
    expect(focused()).toBe('2025');
    expect(items().filter((i) => i.tabIndex === 0)).toEqual([item('2025')]);
    const e = await key('ArrowRight');
    expect(e.defaultPrevented).toBe(true);
    expect(api.library.calls).toContain('list /photos/2025');
    expect(names()).toEqual(['photos', '2024', '2025', 'Bergtour', 'Reise']);
    expect(focused()).toBe('2025');
    await key('ArrowRight');
    expect(focused()).toBe('Bergtour');
    await key('End');
    expect(focused()).toBe('Reise');
    await key('ArrowLeft');
    expect(focused()).toBe('2025');
    await key('ArrowLeft');
    expect(names()).toEqual(['photos', '2024', '2025']);
    await key('ArrowLeft');
    expect(focused()).toBe('photos');
    await key('ArrowUp');
    expect(focused()).toBe('photos');
  });

  it('opens a folder with Enter, Space and a click, the arrow only unfolds it', async () => {
    const { api, item, key, settle } = await setup();
    item('2024').focus();
    await key('Enter');
    expect(api.photos.calls.at(-1)).toBe('open /photos/2024');
    item('2025').focus();
    await key(' ');
    expect(api.photos.calls.at(-1)).toBe('open /photos/2025');
    expect(item('2025').getAttribute('aria-selected')).toBe('true');
    item('2024').click();
    await settle();
    expect(api.photos.calls.at(-1)).toBe('open /photos/2024');
    const opened = api.photos.calls.length;
    item('2025').querySelector<HTMLElement>('.arrow')!.click();
    await settle();
    expect(item('Bergtour')).toBeDefined();
    expect(api.photos.calls).toHaveLength(opened);
  });

  it('letters stay shortcuts: they do not move the cursor', async () => {
    const { items, focused, key } = await setup();
    items()[0].focus();
    const e = await key('2');
    expect(e.defaultPrevented).toBe(false);
    expect(focused()).toBe('photos');
  });

  it('the arrow goes away when there is nothing in the folder, and that is said', async () => {
    const { item, key } = await setup();
    item('2024').focus();
    await key('ArrowRight');
    expect(item('2024').hasAttribute('aria-expanded')).toBe(false);
    expect(item('2024').querySelector('.arrow')?.classList).toContain('none');
    expect(TestBed.inject(NoticeService).spoken()).toBe('2024 has no subfolders.');
  });

  it('says why a folder cannot be read and reads it again on request', async () => {
    const { api, el, item, names, key } = await setup(({ library }) =>
      library.failList.set('/photos/2025', { code: 'permission_denied', message: 'secret' }),
    );
    item('2025').focus();
    await key('ArrowRight');
    expect(el.querySelector('.error')?.textContent).toContain('No permission to read this.');
    expect(el.textContent).not.toContain('secret');
    expect(item('2025').getAttribute('aria-description')).toBe('No permission to read this.');
    expect(item('2025').getAttribute('aria-expanded')).toBe('false');
    // it does not ask again by itself
    const list = () => api.library.calls.filter((c) => c === 'list /photos/2025').length;
    expect(list()).toBe(1);
    api.library.failList.clear();
    await key('ArrowRight');
    expect(list()).toBe(2);
    expect(el.querySelector('.error')).toBeNull();
    expect(names()).toContain('Bergtour');
  });

  it('"Try again" does the same for the mouse', async () => {
    const { api, el, item, names, settle } = await setup(({ library }) =>
      library.failList.set('/photos/2025', { code: 'io', message: '' }),
    );
    item('2025').querySelector<HTMLElement>('.arrow')!.click();
    await settle();
    api.library.failList.clear();
    el.querySelector<HTMLElement>('.error button')!.click();
    await settle();
    expect(names()).toContain('Bergtour');
  });

  it('so does the arrow of the folder', async () => {
    const { api, item, names, settle } = await setup(({ library }) =>
      library.failList.set('/photos/2025', { code: 'io', message: '' }),
    );
    const arrow = () => item('2025').querySelector<HTMLElement>('.arrow')!;
    arrow().click();
    await settle();
    api.library.failList.clear();
    arrow().click();
    await settle();
    expect(names()).toContain('Bergtour');
  });

  it('opens down to the folder that is shown, once: what is closed then stays closed', async () => {
    const { api, item, names, settle, library } = await setup();
    await library.open('/photos/2025/Bergtour');
    await settle();
    expect(names()).toEqual(['photos', '2024', '2025', 'Bergtour', 'Reise']);
    expect(item('Bergtour').getAttribute('aria-selected')).toBe('true');
    expect(item('Bergtour').tabIndex).toBe(0);
    // the tree does not take the keys away from the grid
    expect(document.activeElement?.closest('[role=tree]') ?? null).toBeNull();
    item('2025').querySelector<HTMLElement>('.arrow')!.click();
    await library.rescan();
    api.photos.last.finish(photos(1));
    await settle();
    expect(names()).toEqual(['photos', '2024', '2025']);
  });

  it('remembers what is open while the sidebar is hidden, not for another start folder', async () => {
    const { api, item, settle, fixture, mount, library } = await setup();
    item('2025').querySelector<HTMLElement>('.arrow')!.click();
    await settle();
    fixture.destroy();
    const again = await mount();
    expect(again.el.textContent).toContain('Bergtour');
    api.library.picked = {
      roots: [ref('/other')],
      recent: [],
      canPick: true,
      capabilities: { writable: true, canPick: true, canExportToFolder: true },
    };
    api.library.tree['/other'] = [folder('/other/2025')];
    await library.useRecent('x');
    await settle();
    const names = [...again.el.querySelectorAll('.name')].map((n) => n.textContent);
    expect(names).toEqual(['other', '2025']);
  });

  it('goes to the photos when it lies over them', async () => {
    const { item, settle } = await setup();
    const layout = TestBed.inject(LayoutStore);
    layout.narrow.set(true);
    layout.overlay.set('sidebar');
    item('2024').click();
    await settle();
    expect([layout.overlay(), layout.gridRequests()]).toEqual([null, 1]);
  });

  it('has a menu for the folder under the pointer, which does not open it', async () => {
    const { item, settle, library, el } = await setup();
    const menus = TestBed.inject(ContextMenuService);
    const right = (target: Element, init: MouseEventInit = {}) =>
      target.dispatchEvent(
        new MouseEvent('contextmenu', {
          clientX: 30,
          clientY: 50,
          button: 2,
          bubbles: true,
          ...init,
        }),
      );
    right(item('2025').querySelector('.name')!);
    await settle();
    expect(menus.open()).toMatchObject({
      label: '2025',
      anchor: { x: 30, top: 50, bottom: 50 },
      keyboard: false,
      before: item('2025'),
    });
    expect(
      menus
        .open()!
        .items()
        .map((i) => i?.key),
    ).toContain('rescan');
    expect(item('2025').tabIndex).toBe(0);
    expect(library.path()).toBe('/photos');
    menus.close();
    right(el.querySelector('ul')!);
    expect(menus.open()).toBeNull();
  });

  it('opens the menu of the folder with the cursor by key, whoever sends it', async () => {
    const { item, settle, fixture, key } = await setup();
    const menus = TestBed.inject(ContextMenuService);
    fixture.componentInstance.focus();
    await key('ArrowDown');
    vi.spyOn(item('2024'), 'getBoundingClientRect').mockReturnValue(new DOMRect(5, 60, 200, 20));
    await key('ContextMenu');
    const wanted = { label: '2024', anchor: { x: 5, top: 60, bottom: 80 }, keyboard: true };
    expect(menus.open()).toMatchObject(wanted);
    menus.close();
    // Windows: the browser turns the key into this event on the row with the focus
    item('2024').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    await settle();
    expect(menus.open()).toMatchObject(wanted);
  });

  it('names a listing that was cut', () => {
    const many = { ...listing('/a', [folder('/a/1'), folder('/a/2')]), truncated: true };
    const rows = treeRows([ref('/a'), ref('/b')], new Set(['/a']), {
      listing: (path) => (path === '/a' ? many : undefined),
      error: () => undefined,
      count: () => null,
    });
    expect(rows.map((r) => [r.kind, r.path, r.level])).toEqual([
      ['folder', '/a', 1],
      ['folder', '/a/1', 2],
      ['folder', '/a/2', 2],
      ['cut', '/a', 2],
      ['folder', '/b', 1],
    ]);
  });

  it('says that nothing is opened yet', async () => {
    const { el } = await setup(({ library }) => {
      library.state = {
        roots: [],
        recent: [],
        canPick: true,
        capabilities: { writable: true, canPick: true, canExportToFolder: true },
      };
    });
    expect(el.querySelector('[role=tree]')).toBeNull();
    expect(el.textContent).toContain('No folder opened yet.');
  });

  it('shows numbers from a finished scan', async () => {
    const { api, item, settle } = await setup();
    await openWith(api.photos, photos(3), '/photos/2025/Reise');
    api.photos.last.emit({ kind: 'counts', items: [{ path: '/photos/2025/Reise', photos: 3 }] });
    await settle();
    expect(item('Reise').querySelector('.count')?.textContent).toBe('3');
  });
});
