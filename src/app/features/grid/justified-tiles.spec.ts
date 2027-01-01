import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { folder, photos } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { ActionService } from '../../core/actions/action.service';
import { PhotoMeta } from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { LibraryStore } from '../library/library.store';
import { ContextMenuService } from '../menus/context-menu.service';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewActions } from '../shell/view-actions';
import { ViewerStore } from '../viewer/viewer.store';
import { JustifiedTiles, LEARN_MS } from './justified-tiles';
import { PhotoGrid } from './photo-grid';
import { UniformTiles } from './uniform-tiles';

const WIDTH = 1000;
const HEIGHT = 600;

/** jsdom has no layout: every element is as large as the window of the grid. */
function giveSize(width: () => number): void {
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    const heights = [...this.children].map((c) => parseFloat((c as HTMLElement).style.height) || 0);
    return Math.max(HEIGHT, ...heights);
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(width);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(HEIGHT);
}

describe('PhotoGrid with justified rows', () => {
  let api: ReturnType<typeof fakes>;
  let fixture: ComponentFixture<PhotoGrid>;
  let store: PhotosStore;
  let settings: SettingsStore;
  let resized: (() => void)[];
  let width: number;

  beforeEach(async () => {
    width = WIDTH;
    giveSize(() => width);
    resized = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly fn: () => void) {}
        observe() {
          resized.push(this.fn);
        }
        unobserve = () => undefined;
        disconnect() {
          resized = resized.filter((f) => f !== this.fn);
        }
      },
    );
    api = fakes();
    api.library.tree = {};
    settings = TestBed.inject(SettingsStore);
    settings.set('grid.justified', true);
    fixture = TestBed.createComponent(PhotoGrid);
    document.body.append(fixture.nativeElement);
    store = TestBed.inject(PhotosStore);
    await fixture.whenStable();
  });
  afterEach(() => {
    fixture.nativeElement.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const el = () => fixture.nativeElement as HTMLElement;
  const settle = async () => {
    await fixture.whenStable();
    await tick(20);
    fixture.detectChanges();
  };
  const part = <T>(type: new (...args: never[]) => T) =>
    fixture.debugElement.query(By.directive(type))?.componentInstance as T;
  const viewport = () => part(JustifiedTiles).tableApi()!.getTableScope().scrollViewport;
  const tile = (id: string) => el().querySelector<HTMLElement>(`[data-photo-id="${id}"]`);
  const current = () =>
    [...el().querySelectorAll<HTMLElement>('.pc-current')].map((t) => t.dataset['photoId']);
  const press = async (key: string) => {
    const host = part(JustifiedTiles).tableApi()!.getTableScope().hostElement;
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    host.dispatchEvent(e);
    await settle();
    return e;
  };
  const scrollTo = async (top: number) => {
    fixture.debugElement
      .query(By.directive(JustifiedTiles))
      .nativeElement.dispatchEvent(new Event('wheel'));
    part(JustifiedTiles).tableApi()!.scrollToPixel(0, top);
    await settle();
  };
  const meta = (w: number, h: number): PhotoMeta => ({ width: w, height: h, takenMs: null });

  it('shows the photos in rows and reads their shapes', async () => {
    const list = photos(60);
    await openWith(api.photos, list);
    await settle();
    expect(part(UniformTiles)).toBeUndefined();
    // 4:3 as long as nothing is known
    expect(tile(list[0].id)!.style.width).toBe(tile(list[1].id)!.style.width);
    const run = api.photos.metaRuns[0];
    run.emit({
      kind: 'items',
      items: list.map((p, i) => ({ id: p.id, meta: i % 2 ? meta(2000, 3000) : meta(3000, 2000) })),
    });
    run.emit({ kind: 'done', cancelled: false });
    await settle();
    const [a, b] = list.map((p) => parseFloat(tile(p.id)?.style.width ?? '0'));
    expect(a / b).toBeCloseTo(9 / 4, 1);
  });

  it('learns the shape from the thumbnail until the file tells', async () => {
    const list = photos(12);
    await openWith(api.photos, list);
    await settle();
    const before = tile(list[0].id)!;
    const img = before.querySelector('img')!;
    Object.defineProperty(img, 'naturalWidth', { value: 200 });
    Object.defineProperty(img, 'naturalHeight', { value: 300 });
    img.dispatchEvent(new Event('load'));
    await tick(LEARN_MS + 30);
    const wide = parseFloat(tile(list[1].id)!.style.width);
    expect(parseFloat(tile(list[0].id)!.style.width)).toBeLessThan(wide * 0.6);
    // the same tile with the same image in a new row
    expect(tile(list[0].id)).toBe(before);
    expect(before.querySelector('img')).toBe(img);
  });

  it('a click puts the cursor on the photo, a double click opens it', async () => {
    const list = photos(12);
    await openWith(api.photos, list);
    await settle();
    const img = tile(list[5].id)!.querySelector('img')!;
    img.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(store.cursor()).toBe(list[5].id);
    expect(current()).toEqual([list[5].id]);
    // the row was not drawn again for it
    expect(tile(list[5].id)!.querySelector('img')).toBe(img);
    const tiles = part(JustifiedTiles) as unknown as { onActivated(e: object): void };
    tiles.onActivated({ originalEvent: { target: img } });
    expect(TestBed.inject(ViewerStore).open()).toBe(true);
  });

  it('supports Mod+Click, Shift+Click, Shift+Arrow and plain click multi-select in justified rows', async () => {
    const list = photos(8);
    await openWith(api.photos, list);
    await settle();
    const selection = TestBed.inject(SelectionStore);

    // Plain click sets cursor and anchor
    tile(list[1].id)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(selection.count()).toBe(0);
    expect(selection.anchorId()).toBe(list[1].id);

    // Shift+Click selects inclusive range
    tile(list[4].id)!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    await settle();
    expect([...selection.selectedIds()]).toEqual(list.slice(1, 5).map((p) => p.id));
    expect(el().querySelectorAll('.pc-tile.is-selected')).toHaveLength(4);

    // Mod+Click toggles a single item off
    tile(list[2].id)!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    await settle();
    expect(selection.isSelected(list[2].id)).toBe(false);
    expect(selection.count()).toBe(3);

    // Plain click clears selection
    tile(list[0].id)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await settle();
    expect(selection.count()).toBe(0);

    // Shift+ArrowRight extends selection
    const host = part(JustifiedTiles).tableApi()!.getTableScope().hostElement;
    host.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'ArrowRight',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();
    expect([...selection.selectedIds()]).toEqual([list[0].id, list[1].id]);
  });

  it('opens the folder whose tile was activated', async () => {
    api.library.tree = { '/photos': [folder('/photos/2025', 3)] };
    await openWith(api.photos, photos(1));
    await settle();
    await press('Enter');
    expect(TestBed.inject(LibraryStore).path()).toBe('/photos/2025');
  });

  it('moves with the arrow keys and opens with Enter', async () => {
    const list = photos(60);
    await openWith(api.photos, list);
    await settle();
    // 1000 px, rows of about 160 px, 4:3: the same number in every row
    const inRow = el().querySelectorAll('.pc-row')[0].children.length;
    const e = await press('ArrowRight');
    expect(e.defaultPrevented).toBe(true);
    expect(store.cursor()).toBe(list[1].id);
    await press('ArrowDown');
    expect(store.cursor()).toBe(list[1 + inRow].id);
    await press('ArrowUp');
    await press('ArrowLeft');
    await press('ArrowLeft');
    expect(store.cursor()).toBe(list[0].id);
    await press('End');
    expect(store.cursor()).toBe(list[59].id);
    expect(viewport().scrollTop).toBeGreaterThan(0);
    expect(current()).toEqual([list[59].id]);
    await press('Home');
    expect(viewport().scrollTop).toBe(0);
    await press('Enter');
    expect(TestBed.inject(ViewerStore).open()).toBe(true);
  });

  it('leaves every other key to the app', async () => {
    await openWith(api.photos, photos(12));
    await settle();
    expect((await press('g')).defaultPrevented).toBe(false);
    expect((await press('5')).defaultPrevented).toBe(false);
  });

  it('keeps the first photo in view in its place when the rows change', async () => {
    const list = photos(400);
    await openWith(api.photos, list);
    await settle();
    await scrollTo(3000);
    const first = () => part(JustifiedTiles).place()!.key;
    const key = first();
    const draw = vi.spyOn(part(JustifiedTiles).tableApi()!, 'repaintHard');
    settings.set('grid.tileWidth', 300);
    await settle();
    expect(draw).toHaveBeenCalledTimes(1);
    const seen = [...el().querySelectorAll<HTMLElement>('[data-photo-id]')];
    expect(seen.map((t) => t.dataset['photoId'])).toContain(key);
    // there and back again
    settings.set('grid.tileWidth', 220);
    await settle();
    expect(Math.abs(viewport().scrollTop - 3000)).toBeLessThanOrEqual(2);
  });

  it('keeps the photo with the cursor in its place when a search takes others away', async () => {
    const list = photos(400);
    await openWith(api.photos, list);
    await settle();
    store.setCursor(list[249].id);
    await settle();
    part(JustifiedTiles)
      .tableApi()!
      .scrollToPixel(0, viewport().scrollTop + 150);
    const offset = () => {
      const row = tile(list[249].id)!.closest('.pc-row')!;
      const { body } = part(JustifiedTiles) as unknown as {
        body: { rowOf(i: number): number; topOf(row: number): number };
      };
      expect(row).not.toBeNull();
      return body.topOf(body.rowOf(store.cursorIndex())) - viewport().scrollTop;
    };
    const before = offset();
    store.query.set('IMG_02');
    await settle();
    expect(store.items()).toHaveLength(100);
    expect(Math.abs(offset() - before)).toBeLessThanOrEqual(1);
  });

  it('draws once for another size, not at all for settings that do not concern it', async () => {
    await openWith(api.photos, photos(100));
    await settle();
    const table = part(JustifiedTiles).tableApi()!;
    const hard = vi.spyOn(table, 'repaintHard');
    const soft = vi.spyOn(table, 'repaint');
    settings.set('grid.tileWidth', 300);
    await settle();
    expect([hard.mock.calls.length, soft.mock.calls.length]).toEqual([1, 0]);
    settings.set('viewer.filmstrip', !settings.get('viewer.filmstrip'));
    await settle();
    expect([hard.mock.calls.length, soft.mock.calls.length]).toEqual([1, 0]);
    settings.set('grid.badges', !settings.get('grid.badges'));
    await settle();
    expect([hard.mock.calls.length, soft.mock.calls.length]).toEqual([1, 1]);
  });

  it('takes a new width at once, with one drawing', async () => {
    await openWith(api.photos, photos(100));
    await settle();
    resized.forEach((fn) => fn());
    const draw = vi.spyOn(part(JustifiedTiles).tableApi()!, 'repaintHard');
    width = 700;
    resized.forEach((fn) => fn());
    expect(draw).toHaveBeenCalledTimes(1);
    const row = el().querySelector('.pc-row')!;
    const widths = [...row.children].map((t) => parseFloat((t as HTMLElement).style.width));
    expect(widths.reduce((a, b) => a + b, 0) + 8 * (widths.length - 1)).toBe(700 - 16);
  });

  it('keeps the place in a window that gets narrower, before the table has the new size', async () => {
    const list = photos(400);
    await openWith(api.photos, list);
    await settle();
    resized.forEach((fn) => fn());
    await scrollTo(3000);
    const [top] = [...el().querySelectorAll<HTMLElement>('[data-photo-id]')]
      .sort((a, b) => Number(a.dataset['itemIndex']) - Number(b.dataset['itemIndex']))
      .map((t) => t.dataset['photoId']!);
    // the scroll area is as wide as before until the table draws
    Object.defineProperty(viewport(), 'clientWidth', { value: WIDTH });
    width = 500;
    window.dispatchEvent(new Event('resize'));
    expect(viewport().scrollTop).toBeGreaterThan(5000);
    expect(tile(top)).not.toBeNull();
  });

  it('keeps search, order, cursor and place when the layout changes, both ways', async () => {
    const list = photos(400);
    await openWith(api.photos, list);
    store.query.set('IMG_0');
    await settle();
    store.setCursor(list[200].id);
    await settle();
    const seen = () =>
      [...el().querySelectorAll<HTMLElement>('.pc-tile img')].map((i) => i.getAttribute('alt'));
    expect(seen()).toContain('IMG_0201.jpg');
    const place = part(JustifiedTiles).place()!;
    settings.set('grid.justified', false);
    await settle();
    expect(part(JustifiedTiles)).toBeUndefined();
    expect(store.cursor()).toBe(list[200].id);
    expect(store.query()).toBe('IMG_0');
    expect(seen()).toContain('IMG_0201.jpg');
    expect(part(UniformTiles).place()).toEqual(place);
    settings.set('grid.justified', true);
    await settle();
    expect(seen()).toContain('IMG_0201.jpg');
    expect(current()).toEqual([list[200].id]);
    expect(part(JustifiedTiles).place()!.key).toBe(place.key);
  });

  it('does not jump to a cursor that was out of view', async () => {
    const list = photos(400);
    await openWith(api.photos, list);
    await settle();
    store.setCursor(list[3].id);
    await settle();
    await scrollTo(4000);
    const place = part(JustifiedTiles).place()!;
    expect(place.withCursor).toBe(false);
    settings.set('grid.justified', false);
    await settle();
    settings.set('grid.justified', true);
    await settle();
    expect(viewport().scrollTop).toBeGreaterThan(3000);
    expect(part(JustifiedTiles).place()!.key).toBe(place.key);
    expect(store.cursor()).toBe(list[3].id);
  });

  describe.each([['justified rows'], ['even tiles']])('context menu, %s', (layout) => {
    let menus: ContextMenuService;
    beforeEach(async () => {
      menus = TestBed.inject(ContextMenuService);
      TestBed.inject(ViewActions).register();
      settings.set('grid.justified', layout === 'justified rows');
      api.library.tree = { '/photos': [folder('/photos/2025')] };
      await openWith(api.photos, photos(6));
      await settle();
    });

    const tileOf = (name: string) =>
      [...el().querySelectorAll<HTMLElement>('.pc-tile')].find((t) => t.title === name)!;
    const right = async (target: () => Element, init: MouseEventInit = { button: 2 }) => {
      // the table drops a second one within 50 ms, and one right after it was made
      await tick(60);
      target().dispatchEvent(
        new MouseEvent('contextmenu', { clientX: 70, clientY: 80, bubbles: true, ...init }),
      );
    };

    it('is about the photo or the folder under the pointer, which gets the cursor', async () => {
      await right(() => tileOf('IMG_0003.jpg').querySelector('.pc-frame')!);
      expect(store.currentPhoto()?.name).toBe('IMG_0003.jpg');
      expect(menus.open()).toMatchObject({
        label: 'IMG_0003.jpg',
        anchor: { x: 70, top: 80, bottom: 80 },
        keyboard: false,
      });
      // the keys go on in the grid afterwards
      expect(el().contains(menus.open()!.before)).toBe(true);
      expect(
        menus
          .open()!
          .items()
          .map((i) => i?.key),
      ).toContain('photo.copyPath');
      menus.close();
      await right(() => tileOf('2025'));
      expect(store.cursor()).toBe('/photos/2025');
      expect(menus.open()!.label).toBe('2025');
      expect(
        menus
          .open()!
          .items()
          .map((i) => i?.key),
      ).toEqual(['show', 'recursive', undefined, 'copy']);
    });

    it('beside the tiles is about the folder that is shown', async () => {
      const cursor = store.cursor();
      await right(() => el());
      expect(menus.open()!.label).toBe('photos');
      expect(
        menus
          .open()!
          .items()
          .map((i) => i?.key),
      ).toContain('rescan');
      expect(store.cursor()).toBe(cursor);
    });

    it('opens by key at the tile with the cursor, whoever sends it', async () => {
      store.setCursor('id-IMG_0002.jpg');
      await settle();
      vi.spyOn(tileOf('IMG_0002.jpg'), 'getBoundingClientRect').mockReturnValue(
        new DOMRect(200, 10, 150, 100),
      );
      const wanted = {
        label: 'IMG_0002.jpg',
        anchor: { x: 275, top: 60, bottom: 60 },
        keyboard: true,
      };
      TestBed.inject(ActionService).run('grid.menu');
      expect(menus.open()).toMatchObject(wanted);
      menus.close();
      await right(() => el().querySelector('.tiles')!, { button: 0 });
      expect(menus.open()).toMatchObject(wanted);
    });
  });

  it('has no menu while no folder is open', () => {
    el().dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true }));
    expect(TestBed.inject(ContextMenuService).open()).toBeNull();
  });

  it('costs nothing while it is off', async () => {
    settings.set('grid.justified', false);
    await settle();
    await openWith(api.photos, photos(30));
    await settle();
    expect(part(JustifiedTiles)).toBeUndefined();
    expect(api.photos.metaRuns).toEqual([]);
  });

  it('refreshes tile thumbnails when editHash changes without repainting on star ratings', async () => {
    const list = photos(4);
    await openWith(api.photos, list);
    await settle();
    const img = tile(list[0].id)!.querySelector('img')!;
    const beforeSrc = img.getAttribute('src')!;
    expect(beforeSrc).toContain('?v=1700000000000-1000');
    expect(beforeSrc).not.toContain('fedcba987654');

    const soft = vi.spyOn(part(JustifiedTiles).tableApi()!, 'repaint');
    await store.setRating([list[0].id], 5);
    await settle();
    expect(soft).not.toHaveBeenCalled();

    store.applyEditState(list[0].id, 'fedcba987654', 1);
    await settle();
    expect(soft).toHaveBeenCalledTimes(1);
    // Same <img> element kept in place with updated editHash cache-buster
    expect(tile(list[0].id)!.querySelector('img')).toBe(img);
    expect(img.getAttribute('src')).toContain('?v=1700000000000-1000-fedcba987654');
  });
});
