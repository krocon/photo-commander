import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { FocusModel, TableApi } from '@guiexpert/table';
import { photo, photos, stats, variantPhoto } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { ActionService } from '../../core/actions/action.service';
import { SettingsStore } from '../../core/settings/settings.store';
import { PhotoEntry } from '../../core/photos/photos.models';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { LibraryStore } from '../library/library.store';
import { ViewerStore } from '../viewer/viewer.store';
import { PhotoGrid } from './photo-grid';
import { UniformTiles } from './uniform-tiles';

describe('PhotoGrid', () => {
  let api: ReturnType<typeof fakes>;
  let fixture: ComponentFixture<PhotoGrid>;
  let store: PhotosStore;

  beforeEach(async () => {
    api = fakes();
    fixture = TestBed.createComponent(PhotoGrid);
    document.body.append(fixture.nativeElement);
    store = TestBed.inject(PhotosStore);
    await fixture.whenStable();
  });
  afterEach(() => fixture.nativeElement.remove());

  const tiles = () => fixture.debugElement.query(By.directive(UniformTiles)).componentInstance;
  const text = () => (fixture.nativeElement as HTMLElement).textContent!;
  const settle = async () => {
    await fixture.whenStable();
    await tick(20);
    fixture.detectChanges();
  };

  it('says what stands in the middle while there is nothing to show', async () => {
    api.library.tree = {};
    await openWith(api.photos, []);
    await settle();
    expect(text()).toContain('No photos in this folder');
    api.photos.failOpen = { code: 'permission_denied', message: 'x' };
    await TestBed.inject(LibraryStore).open('/photos/secret');
    await settle();
    expect(fixture.nativeElement.querySelector('.blank .btn, .blank button')).not.toBeNull();
  });

  it('tells a search without hits from an empty folder', async () => {
    api.library.tree = {};
    await openWith(api.photos, photos(3));
    store.query.set('nothing like this');
    await settle();
    expect(text()).not.toContain('No photos in this folder');
    expect(fixture.nativeElement.querySelector('.blank')).not.toBeNull();
  });

  it('opens the large view with the tile that was activated, folders in place', async () => {
    api.library.tree = {};
    await openWith(api.photos, photos(3));
    await settle();
    const grid = tiles() as { onActivated(e: object): void };
    grid.onActivated({ value: store.visible()[1] });
    const viewer = TestBed.inject(ViewerStore);
    expect(viewer.open()).toBe(true);
    expect(store.cursor()).toBe('id-IMG_0002.jpg');
    viewer.close();
    grid.onActivated({ value: { path: '/photos/2025', name: '2025' } });
    expect(TestBed.inject(LibraryStore).path()).toBe('/photos/2025');
    grid.onActivated({ value: undefined });
  });

  it('takes the keys of the table only when nothing has the focus', async () => {
    await openWith(api.photos, photos(3));
    await settle();
    const key = (k: string, target: Element) => {
      const e = new KeyboardEvent('keydown', { key: k });
      Object.defineProperty(e, 'target', { value: target });
      return fixture.componentInstance.takeKey(e);
    };
    expect(key('ArrowDown', document.body)).toBe(true);
    expect(key('x', document.body)).toBe(false);
    expect(key('ArrowDown', fixture.nativeElement.querySelector('.tiles'))).toBe(false);
  });

  it('keeps the cursor on the first photo while a scan fills in before it', async () => {
    api.library.tree = {};
    await TestBed.inject(LibraryStore).open('/photos');
    const all = photos(9);
    const send = (part: PhotoEntry[]) => api.photos.last.emit({ kind: 'batch', photos: part });
    send(all.slice(6));
    await settle();
    expect(store.cursor()).toBe(all[6].id);
    // the table takes its focus along to where the item is now, as it does for new columns
    const grid = tiles() as {
      tableApi(): TableApi;
      focusModel: FocusModel;
    };
    const table = grid.tableApi();
    const draw = table.repaintHard.bind(table);
    vi.spyOn(table, 'repaintHard').mockImplementation((o) => {
      draw(o);
      const i = store.items().indexOf(all[6]);
      const columns = table.getTableModel().getColumnCount();
      grid.focusModel.setFocus(Math.floor(i / columns), i % columns);
    });
    send(all.slice(0, 6));
    api.photos.last.emit({ kind: 'done', scannedAt: 0, stats: stats({ photos: 9 }) });
    await settle();
    expect(store.items().length).toBe(9);
    expect(store.cursor()).toBe(all[0].id);
    expect(store.cursorChosen()).toBe(false);
  });

  it('follows the settings for size and crop', async () => {
    await openWith(api.photos, photos(3));
    TestBed.inject(SettingsStore).set('grid.fit', 'cover');
    await settle();
    expect(fixture.nativeElement.querySelector('.tiles.cover')).not.toBeNull();
  });

  it('registers selectAll, clearSelection and toggleSelect and handles click modifiers & stack badge', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
    try {
      api.library.tree = {};
      const a = photo('a.jpg');
      const a01 = variantPhoto(a, '01');
      const b = photo('b.jpg');
      const c = photo('c.jpg');
      await openWith(api.photos, [a, a01, b, c]);
      await settle();

      const actions = TestBed.inject(ActionService);
      const selection = TestBed.inject(SelectionStore);
      const settings = TestBed.inject(SettingsStore);

      actions.run('photos.selectAll');
      await settle();
      expect(selection.count()).toBe(4);
      actions.run('photos.clearSelection');
      await settle();
      expect(selection.count()).toBe(0);

      store.setCursor(a.id);
      actions.run('photos.toggleSelect');
      await settle();
      expect(selection.isSelected(a.id)).toBe(true);

      // Click modifiers in uniform tiles
      const tileEl = (rel: string) =>
        [...fixture.nativeElement.querySelectorAll('.pc-tile')].find(
          (t: HTMLElement) => t.title === rel,
        ) as HTMLElement;
      tileEl('b.jpg').dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      await settle();
      expect([...selection.selectedIds()]).toEqual([a.id, a01.id, b.id]);

      // Shift+ArrowRight extends selection in uniform tiles
      const gridEl = fixture.nativeElement.querySelector('app-uniform-tiles') as HTMLElement;
      gridEl.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await settle();
      expect([...selection.selectedIds()]).toEqual([a.id, a01.id, b.id, c.id]);

      // Stack mode collapses a + a01 and clicking .pc-stack expands without opening viewer
      settings.set('grid.stackVariants', true);
      await settle();
      expect(store.visible().map((p) => p.id)).toEqual([a.id, b.id, c.id]);
      const stackBtn = fixture.nativeElement.querySelector('.pc-stack') as HTMLButtonElement;
      expect(stackBtn).not.toBeNull();
      expect(stackBtn.textContent).toBe('+1');
      stackBtn.click();
      await settle();
      expect(TestBed.inject(ViewerStore).open()).toBe(false);
      expect(store.visible().map((p) => p.id)).toEqual([a.id, a01.id, b.id, c.id]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refreshes uniform tile thumbnails when editHash changes without repainting on star ratings', async () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
    try {
      api.library.tree = {};
      const list = photos(3);
      await openWith(api.photos, list);
      await settle();

      const firstImg = () =>
        fixture.nativeElement.querySelector('.pc-tile img') as HTMLImageElement;
      expect(firstImg().getAttribute('src')).toContain('?v=1700000000000-1000');
      expect(firstImg().getAttribute('src')).not.toContain('a1b2c3d4e5f6');

      const table = (tiles() as { tableApi(): TableApi }).tableApi();
      const soft = vi.spyOn(table, 'repaint');
      await store.setRating([list[0].id], 4);
      await settle();
      expect(soft).not.toHaveBeenCalled();

      store.applyEditState(list[0].id, 'a1b2c3d4e5f6', 1);
      await settle();
      expect(soft).toHaveBeenCalledTimes(1);
      expect(firstImg().getAttribute('src')).toContain('?v=1700000000000-1000-a1b2c3d4e5f6');
    } finally {
      vi.restoreAllMocks();
    }
  });
});
