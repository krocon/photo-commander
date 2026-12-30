import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { FocusModel, TableApi } from '@guiexpert/table';
import { photos, stats } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { SettingsStore } from '../../core/settings/settings.store';
import { PhotoEntry } from '../../core/photos/photos.models';
import { PhotosStore } from '../photos/photos.store';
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
});
