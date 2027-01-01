import { TestBed } from '@angular/core/testing';
import { folder, listing, photo, photoInfo, photos, variantPhoto } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { Host } from '../../core/backend/host';
import { SettingsStore } from '../../core/settings/settings.store';
import { NoticeService } from '../../shared/notices';
import { FolderCache } from '../library/folder-cache';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewActions } from '../shell/view-actions';
import { ViewerStore } from '../viewer/viewer.store';
import { ContextMenu, placeMenu } from './context-menu';
import { byKeyboard, ContextMenuService, MenuAnchor } from './context-menu.service';
import { LONG_PRESS_MS, LongPress } from './long-press';

const AT: MenuAnchor = { x: 40, top: 60, bottom: 60 };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function setup(host: Host = 'web') {
  const api = fakes({ host });
  TestBed.inject(ViewActions).register();
  await openWith(api.photos, photos(3));
  TestBed.inject(PhotosStore).setCursor('id-IMG_0001.jpg');
  const before = document.createElement('button');
  document.body.append(before);
  before.focus();
  const fixture = TestBed.createComponent(ContextMenu);
  const el = fixture.nativeElement as HTMLElement;
  document.body.append(el);
  const menus = TestBed.inject(ContextMenuService);
  const settle = () => fixture.whenStable();
  const entries = () => [...el.querySelectorAll<HTMLElement>('[role=menu] [tabindex]')];
  const labels = () => entries().map((e) => e.querySelector('.label')!.textContent!.trim());
  const entry = (label: string) => entries()[labels().indexOf(label)];
  const key = async (k: string) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(e);
    await settle();
  };
  await settle();
  return { api, before, el, menus, settle, entries, labels, entry, key };
}

describe('placeMenu', () => {
  const size = { width: 200, height: 300 };
  const window = { width: 1000, height: 800 };

  it('opens below and to the right of the point', () => {
    expect(placeMenu({ x: 100, top: 90, bottom: 110 }, size, window)).toEqual({ x: 100, y: 110 });
  });

  it('opens above when there is no room below, and never leaves the window', () => {
    expect(placeMenu({ x: 950, top: 690, bottom: 710 }, size, window)).toEqual({ x: 792, y: 390 });
    // neither above nor below: as far up as needed
    const low = { width: 1000, height: 400 };
    expect(placeMenu({ x: 0, top: 200, bottom: 200 }, size, low)).toEqual({ x: 8, y: 92 });
    expect(placeMenu({ x: 0, top: 200, bottom: 200 }, size, { width: 150, height: 200 })).toEqual({
      x: 8,
      y: 8,
    });
  });
});

describe('ContextMenu', () => {
  it('of a photo in a browser: look at it, load it, copy its path', async () => {
    const { menus, settle, labels, entry, el } = await setup();
    expect(el.querySelector('[role=menu]')).toBeNull();
    menus.photo(AT);
    await settle();
    expect(labels()).toEqual([
      'Show large',
      'Photo info',
      'Export photos…',
      'Download original',
      'Copy path',
    ]);
    expect(el.querySelector('[role=menu]')!.getAttribute('aria-label')).toBe('IMG_0001.jpg');
    expect(entry('Show large').querySelector('kbd')!.textContent).toBe('Enter');
    entry('Show large').click();
    await settle();
    expect(TestBed.inject(ViewerStore).open()).toBe(true);
    expect(el.querySelector('[role=menu]')).toBeNull();
  });

  it('of a photo in the desktop app has the programs of the system instead of the download', async () => {
    const { api, menus, settle, labels, entry } = await setup('desktop');
    menus.photo(AT);
    await settle();
    expect(labels()).toEqual([
      'Show large',
      'Photo info',
      'Export photos…',
      'Open with default app',
      'Show in file manager',
      'Copy path',
    ]);
    entry('Open with default app').click();
    expect(api.photos.calls.at(-1)).toBe('openExternal scan-1 id-IMG_0001.jpg');
  });

  it('opened with the keyboard starts on the first entry, with the mouse on none', async () => {
    const { menus, settle, entries, key, before, el } = await setup();
    menus.photo(AT, true);
    await settle();
    expect(document.activeElement).toBe(entries()[0]);
    await key('Escape');
    expect(el.querySelector('[role=menu]')).toBeNull();
    expect(document.activeElement).toBe(before);

    menus.photo(AT);
    await settle();
    expect(document.activeElement).toBe(el.querySelector('[role=menu]'));
    // nothing is chosen yet
    await key('Enter');
    expect(menus.open()).not.toBeNull();
    await key('ArrowDown');
    expect(document.activeElement).toBe(entries()[0]);
    await key('Tab');
    expect(menus.open()).toBeNull();
    expect(document.activeElement).toBe(before);
  });

  it('a click beside it only closes it; so do the wheel and another window size', async () => {
    const { menus, settle, el } = await setup();
    for (const close of [
      () => el.click(),
      () => el.dispatchEvent(new WheelEvent('wheel', { bubbles: true })),
      () => window.dispatchEvent(new Event('resize')),
      () => window.dispatchEvent(new Event('blur')),
    ]) {
      menus.photo(AT);
      await settle();
      close();
      expect(menus.open()).toBeNull();
      await settle();
    }
  });

  it('a right click beside it opens the menu of what is there', async () => {
    const { menus, settle, before, el } = await setup();
    const asked: number[][] = [];
    before.addEventListener('contextmenu', (e) => asked.push([e.clientX, e.clientY, e.button]));
    document.elementsFromPoint = () => [el, before];
    menus.photo(AT);
    await settle();
    const e = new MouseEvent('contextmenu', { clientX: 7, clientY: 9, button: 2, bubbles: true });
    el.dispatchEvent(e);
    expect(menus.open()).toBeNull();
    expect(asked).toEqual([[7, 9, 2]]);
  });

  it('of a folder shows it, with or without its subfolders', async () => {
    const { api, menus, settle, labels, entry } = await setup();
    const library = TestBed.inject(LibraryStore);
    menus.folder(folder('/photos/2025'), AT, 'tree');
    await settle();
    expect(labels()).toEqual(['Show photos', 'With subfolders', 'Read again', 'Copy path']);
    expect(entry('With subfolders').getAttribute('aria-checked')).toBe('false');
    entry('With subfolders').click();
    await tick();
    expect(library.path()).toBe('/photos/2025');
    expect(api.photos.calls.at(-1)).toBe('open /photos/2025 recursive');
    menus.folder(folder('/photos/2024'), AT, 'tree');
    await settle();
    entry('Show photos').click();
    await tick();
    expect(api.photos.calls.at(-1)).toBe('open /photos/2024 recursive');
    // the folder that is shown
    menus.folder(folder('/photos/2024'), AT, 'tree');
    await settle();
    expect(entry('With subfolders').getAttribute('aria-checked')).toBe('true');
    entry('With subfolders').click();
    await tick();
    expect(api.photos.calls.at(-1)).toBe('open /photos/2024');
  });

  it('shows the photos of a folder where the sidebar lies over them', async () => {
    const { menus, settle, entry } = await setup();
    const layout = TestBed.inject(LayoutStore);
    layout.narrow.set(true);
    layout.toggle('sidebar');
    expect(layout.overlay()).not.toBeNull();
    menus.folder(folder('/photos/2025'), AT, 'tree');
    await settle();
    entry('Show photos').click();
    expect(layout.overlay()).toBeNull();
  });

  it('reads a folder again: its subfolders, and its photos when they are shown', async () => {
    const { api, menus, settle, entry } = await setup();
    const cache = TestBed.inject(FolderCache);
    await cache.load('/photos/2025');
    api.library.tree['/photos/2025'] = [folder('/photos/2025/New')];
    const opened = api.photos.scans.length;
    menus.folder(folder('/photos/2025'), AT, 'tree');
    await settle();
    entry('Read again').click();
    await tick();
    expect(cache.listing('/photos/2025')!.folders.map((f) => f.name)).toEqual(['New']);
    expect(api.photos.scans).toHaveLength(opened);
    menus.folder(folder('/photos'), AT, 'tree');
    await settle();
    entry('Read again').click();
    await tick();
    expect(api.photos.scans).toHaveLength(opened + 1);
  });

  it('offers for a tile and for the shown folder only what has an effect there', async () => {
    const { menus, settle, labels } = await setup();
    menus.folder(folder('/photos/2025'), AT, 'tile');
    await settle();
    expect(labels()).toEqual(['Show photos', 'With subfolders', 'Copy path']);
    menus.folder(folder('/photos'), AT, 'shown');
    await settle();
    expect(labels()).toEqual(['With subfolders', 'Read again', 'Copy path']);
  });

  it('copies the path of a folder as the backend shows it, and says so', async () => {
    const { api, menus, settle, entry } = await setup();
    const notices = TestBed.inject(NoticeService);
    const show = vi.spyOn(notices, 'show');
    const copied: string[] = [];
    document.execCommand = () => {
      copied.push(document.querySelector('textarea')!.value);
      return true;
    };
    vi.spyOn(api.library, 'listFolders').mockResolvedValue({
      ...listing('/mnt/x/2025'),
      location: 'Fotos/2025',
    });
    menus.folder(folder('/mnt/x/2025'), AT, 'tree');
    await settle();
    entry('Copy path').click();
    await tick();
    expect(copied).toEqual(['Fotos/2025']);
    expect(show).toHaveBeenLastCalledWith('Path copied.');

    vi.spyOn(api.library, 'listFolders').mockRejectedValue({
      code: 'permission_denied',
      message: 'x',
    });
    menus.folder(folder('/mnt/x/secret'), AT, 'tree');
    await settle();
    entry('Copy path').click();
    await tick();
    expect(show).toHaveBeenLastCalledWith(expect.any(String), 'error');
    expect(copied).toHaveLength(1);
  });

  it('follows what happens meanwhile', async () => {
    const { api, menus, settle, entry } = await setup();
    api.photos.infos.set('id-IMG_0001.jpg', photoInfo());
    menus.photo(AT);
    await settle();
    expect(entry('Photo info').getAttribute('aria-checked')).toBe(
      String(TestBed.inject(LayoutStore).inspector()),
    );
    expect(entry('Copy path').getAttribute('aria-disabled')).toBeNull();
    TestBed.inject(PhotosStore).query.set('no such photo');
    await settle();
    expect(entry('Copy path').getAttribute('aria-disabled')).toBe('true');
  });

  it('is the way back when all panels are hidden, also for a finger', async () => {
    const { menus, settle, labels, entry } = await setup();
    const layout = TestBed.inject(LayoutStore);
    layout.toggleFocusMode();
    menus.photo(AT);
    await settle();
    expect(labels().at(-1)).toBe('Hide all panels');
    expect(entry('Hide all panels').getAttribute('aria-checked')).toBe('true');
    entry('Hide all panels').click();
    expect(layout.focusMode()).toBe(false);
    layout.toggleFocusMode();
    menus.folder(folder('/photos'), AT, 'shown');
    await settle();
    expect(labels().at(-1)).toBe('Hide all panels');
  });

  it('draws nothing of a file name as markup', async () => {
    const { api, menus, settle, el } = await setup();
    api.photos.last.finish([]);
    menus.folder({ path: '/x', name: '<img src=x>' }, AT, 'tree');
    await settle();
    expect(el.querySelector('img')).toBeNull();
    expect(el.querySelector('[role=menu]')!.getAttribute('aria-label')).toBe('<img src=x>');
  });

  it('includes tagging items only when the library is writable', async () => {
    const { api, menus, settle, labels, entry } = await setup('desktop');
    const library = TestBed.inject(LibraryStore);
    const store = TestBed.inject(PhotosStore);
    // Read-only by default (state not loaded)
    menus.photo(AT);
    await settle();
    expect(labels()).not.toContain('Rate 5 stars');
    menus.close();

    // Writable: rating, colour and rejected entries appear and work
    library.state.set(api.library.state);
    menus.photo(AT);
    await settle();
    expect(labels()).toContain('Rate 5 stars');
    expect(labels()).toContain('Toggle red label');
    expect(labels()).toContain('Toggle rejected');
    entry('Rate 5 stars').click();
    await settle();
    expect(store.tagsOf('id-IMG_0001.jpg').rating).toBe(5);
  });

  it('offers variant actions when writable and stack expand/collapse when stacking is active', async () => {
    const { api, menus, settle, labels, entry } = await setup('desktop');
    const library = TestBed.inject(LibraryStore);
    const store = TestBed.inject(PhotosStore);
    const settings = TestBed.inject(SettingsStore);
    const base = photo('DSC01510.ARW');
    const v01 = variantPhoto(base, '01');
    await openWith(api.photos, [base, v01], '/photos/variants');
    library.state.set(api.library.state);

    // On base photo: create & duplicate, not rename/delete
    store.setCursor(base.id);
    menus.photo(AT);
    await settle();
    expect(labels()).toContain('New development (variant)');
    expect(labels()).toContain('Duplicate development');
    expect(labels()).not.toContain('Rename variant…');
    expect(labels()).not.toContain('Delete variant…');
    menus.close();

    // On variant: also rename & delete
    store.setCursor(v01.id);
    menus.photo(AT);
    await settle();
    expect(labels()).toContain('Rename variant…');
    expect(labels()).toContain('Delete variant…');
    menus.close();

    // Stack mode: Expand stack / Collapse stack
    settings.set('grid.stackVariants', true);
    store.setCursor(base.id);
    menus.photo(AT);
    await settle();
    expect(labels()).toContain('Expand stack');
    entry('Expand stack').click();
    await settle();
    expect(store.visible().map((p) => p.id)).toEqual([base.id, v01.id]);

    menus.photo(AT);
    await settle();
    expect(labels()).toContain('Collapse stack');
  });
});

describe('byKeyboard', () => {
  it('tells the key of a menu from a pointer', () => {
    const e = (init: MouseEventInit & { pointerType?: string }) => {
      const event = new MouseEvent('contextmenu', init);
      if (init.pointerType !== undefined)
        Object.defineProperty(event, 'pointerType', { value: init.pointerType });
      return event;
    };
    expect(byKeyboard(e({ button: 2 }))).toBe(false);
    expect(byKeyboard(e({ button: 0, ctrlKey: true }))).toBe(false);
    expect(byKeyboard(e({ button: 0, pointerType: 'touch' }))).toBe(false);
    expect(byKeyboard(e({ button: 0, pointerType: '' }))).toBe(true);
    expect(byKeyboard(e({ button: 0 }))).toBe(true);
  });
});

describe('LongPress', () => {
  function touch(type: string, target: Element, init: PointerEventInit = {}) {
    const e = new PointerEvent(type, {
      pointerId: 1,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 20,
      clientY: 30,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(e);
  }

  async function press() {
    const all = await setup();
    vi.useFakeTimers();
    TestBed.inject(LongPress).attach(document);
    const asked: MouseEvent[] = [];
    all.before.addEventListener('contextmenu', (e) => {
      asked.push(e);
      all.menus.photo(AT);
    });
    const clicked = vi.fn();
    all.before.addEventListener('click', clicked);
    return { ...all, asked, clicked };
  }

  it('asks for the menu where a browser does not, and swallows the click of the release', async () => {
    const { before, asked, clicked, menus } = await press();
    touch('pointerdown', before);
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(asked).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(asked.map((e) => [e.clientX, e.clientY, byKeyboard(e)])).toEqual([[20, 30, false]]);
    expect(menus.open()).not.toBeNull();
    // the browser comes with its own a moment later
    before.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    touch('pointerup', before);
    before.click();
    expect(asked).toHaveLength(1);
    expect(clicked).not.toHaveBeenCalled();
    // the next touch is a new one
    touch('pointerdown', before);
    touch('pointerup', before);
    before.click();
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('leaves it to the browser that has one', async () => {
    const { before, asked } = await press();
    touch('pointerdown', before);
    before.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(asked).toHaveLength(1);
  });

  it('is none when the finger moves, a second one comes, it ends early, or it is a mouse', async () => {
    const { before, asked } = await press();
    const wait = () => vi.advanceTimersByTime(LONG_PRESS_MS);
    touch('pointerdown', before);
    touch('pointermove', before, { clientX: 20, clientY: 50 });
    wait();
    touch('pointerdown', before);
    touch('pointerdown', before, { pointerId: 2, isPrimary: false });
    wait();
    touch('pointerdown', before);
    touch('pointercancel', before);
    wait();
    touch('pointerdown', before);
    touch('pointerup', before);
    wait();
    touch('pointerdown', before, { pointerType: 'mouse' });
    wait();
    expect(asked).toHaveLength(0);
    // a finger never lies quite still
    touch('pointerdown', before);
    touch('pointermove', before, { clientX: 22, clientY: 31 });
    wait();
    expect(asked).toHaveLength(1);
  });

  it('changes nothing where there is no menu', async () => {
    const { el, clicked, menus } = await press();
    const other = document.createElement('button');
    other.addEventListener('click', clicked);
    document.body.append(other);
    touch('pointerdown', other);
    vi.advanceTimersByTime(LONG_PRESS_MS);
    touch('pointerup', other);
    other.click();
    expect(menus.open()).toBeNull();
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[role=menu]')).toBeNull();
  });
});
