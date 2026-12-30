import { TestBed } from '@angular/core/testing';
import { fakes, openWith, tick } from '../../../testing/setup';
import { photo, photos, stats } from '../../../testing/fixtures';
import { SettingsStore } from '../../core/settings/settings.store';
import { PhotosStore } from './photos.store';

const names = (s: PhotosStore) => s.visible().map((p) => p.name);

function setup() {
  const api = fakes();
  const store = TestBed.inject(PhotosStore);
  const settings = TestBed.inject(SettingsStore);
  TestBed.tick();
  return { api: api.photos, library: api.library, store, settings };
}

describe('PhotosStore', () => {
  it('shows photos while they arrive, in natural order', async () => {
    const { api, library, store } = setup();
    library.tree = {};
    await store.open('/photos', false);
    expect(store.phase()).toBe('scanning');
    api.last.emit({ kind: 'batch', photos: [photo('b10.jpg'), photo('b9.jpg')] });
    expect(names(store)).toEqual(['b9.jpg', 'b10.jpg']);
    api.last.emit({ kind: 'batch', photos: [photo('a1.jpg')] });
    api.last.emit({ kind: 'done', scannedAt: 1, stats: stats({ photos: 3 }) });
    expect(names(store)).toEqual(['a1.jpg', 'b9.jpg', 'b10.jpg']);
    expect(store.phase()).toBe('done');
    // nobody chose anything: the cursor is on the first item, whatever comes in front of it
    expect(store.currentPhoto()?.name).toBe('a1.jpg');
  });

  it('events that come before the answer are not lost, those of the folder before are', async () => {
    const { api, store } = setup();
    await store.open('/photos', false);
    const old = api.last;
    const done = store.open('/other', false);
    old.emit({ kind: 'batch', photos: [photo('old.jpg')] });
    api.last.emit({ kind: 'batch', photos: [photo('new.jpg')] });
    await done;
    expect(old.signal.aborted).toBe(true);
    expect(names(store)).toEqual(['new.jpg']);
  });

  it('reading the folder again keeps what is shown until the new list is there', async () => {
    const { api, store } = setup();
    await openWith(api, photos(3));
    store.setCursor('id-IMG_0002.jpg');
    const second = store.visible()[1];
    await store.reopen();
    expect(store.visible()).toHaveLength(3);
    api.last.emit({ kind: 'batch', photos: [photo('IMG_0002.jpg'), photo('IMG_0009.jpg')] });
    expect(store.visible()).toHaveLength(3);
    api.last.emit({ kind: 'done', scannedAt: 1, stats: stats() });
    expect(names(store)).toEqual(['IMG_0002.jpg', 'IMG_0009.jpg']);
    // the same object: its tile is not drawn again
    expect(store.visible()[0]).toBe(second);
    expect(store.currentPhoto()?.name).toBe('IMG_0002.jpg');
  });

  it('a photo that is gone hands the cursor to what took its place', async () => {
    const { api, store } = setup();
    await openWith(api, photos(3));
    store.setCursor('id-IMG_0002.jpg');
    expect(store.currentPhoto()?.name).toBe('IMG_0002.jpg');
    api.last.emit({ kind: 'diff', added: [], removed: ['id-IMG_0002.jpg'], changed: [] });
    expect(store.currentPhoto()?.name).toBe('IMG_0003.jpg');
  });

  it('a failed scan keeps the known photos and says why', async () => {
    const { api, store } = setup();
    await store.open('/photos', false);
    api.last.emit({ kind: 'cached', photos: photos(2), scannedAt: 1, complete: true });
    api.last.emit({
      kind: 'failed',
      error: { code: 'not_found', message: '' },
      cacheKept: true,
    });
    expect([store.phase(), store.error()?.code]).toEqual(['failed', 'not_found']);
    expect(store.visible()).toHaveLength(2);
  });

  it('filters by words in name and folder and by format; the first hit gets the cursor', async () => {
    const { api, store } = setup();
    await openWith(api, [
      photo('a.jpg', { rel: 'Bergtour/a.jpg' }),
      photo('b.nef', { rel: 'Bergtour/b.nef' }),
      photo('c.heic', { rel: 'Reise/c.heic' }),
    ]);
    store.query.set('berg');
    expect(names(store)).toEqual(['a.jpg', 'b.nef']);
    store.format.set('raw');
    expect(names(store)).toEqual(['b.nef']);
    expect(store.currentPhoto()?.name).toBe('b.nef');
    store.clearFilter();
    // back in the whole list the cursor stays on the hit
    expect(store.currentPhoto()?.name).toBe('b.nef');
    store.format.set('other');
    expect(names(store)).toEqual(['c.heic']);
  });

  it('folders come before the photos and do not count as such', async () => {
    const { api, store, settings } = setup();
    await openWith(api, photos(2));
    await tick();
    expect(store.items()).toHaveLength(4);
    expect(store.current()).toMatchObject({ name: '2024' });
    expect(store.photoIndex()).toBe(-1);
    expect(store.startPhoto()?.name).toBe('IMG_0001.jpg');
    store.setCursor('id-IMG_0002.jpg');
    expect(store.photoIndex()).toBe(1);
    expect(store.step(1)).toBe(false);
    settings.set('grid.folders', false);
    expect(store.items()).toHaveLength(2);
  });

  it('sorts by date taken once the dates are read (E3)', async () => {
    const { api, store, settings } = setup();
    await openWith(api, photos(2));
    settings.set('library.sort', 'taken');
    TestBed.tick();
    const run = api.metaRuns[0];
    run.emit({ kind: 'progress', done: 1, total: 2 });
    expect(store.metaProgress()).toEqual({ done: 1, total: 2 });
    const meta = (takenMs: number) => ({ width: 1, height: 1, takenMs });
    run.emit({
      kind: 'items',
      items: [
        { id: 'id-IMG_0001.jpg', meta: meta(2_000) },
        { id: 'id-IMG_0002.jpg', meta: meta(1_000) },
      ],
    });
    run.emit({ kind: 'done', cancelled: false });
    TestBed.tick();
    expect(names(store)).toEqual(['IMG_0002.jpg', 'IMG_0001.jpg']);
    settings.set('library.sort', 'name');
    TestBed.tick();
    expect(run.signal.aborted).toBe(true);
    expect(names(store)).toEqual(['IMG_0001.jpg', 'IMG_0002.jpg']);
  });

  it('reads the shapes for the justified rows, once for both uses (A44)', async () => {
    const { api, store, settings } = setup();
    await openWith(api, photos(2));
    expect(api.metaRuns).toHaveLength(0);
    settings.set('grid.justified', true);
    TestBed.tick();
    settings.set('library.sort', 'taken');
    TestBed.tick();
    expect(api.metaRuns).toHaveLength(1);
    const [run] = api.metaRuns;
    const before = store.metaRead();
    run.emit({
      kind: 'items',
      items: [{ id: 'id-IMG_0001.jpg', meta: { width: 3000, height: 2000, takenMs: null } }],
    });
    run.emit({ kind: 'done', cancelled: false });
    expect(store.metaRead()).not.toBe(before);
    expect(store.metaOf('id-IMG_0001.jpg')?.width).toBe(3000);
    settings.set('library.sort', 'name');
    TestBed.tick();
    expect(run.signal.aborted).toBe(false);
    settings.set('grid.justified', false);
    TestBed.tick();
    expect(run.signal.aborted).toBe(true);
  });

  it('asks for a forgotten scan once, not for every image (A14)', async () => {
    const { api, store } = setup();
    await openWith(api, photos(2));
    store.imagesLost('scan-1');
    store.imagesLost('scan-1');
    await tick();
    expect(api.scans).toHaveLength(2);
    api.last.finish(photos(2));
    store.imagesLost('scan-2');
    await tick();
    expect(api.scans).toHaveLength(2);
  });
});
