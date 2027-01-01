import { TestBed } from '@angular/core/testing';
import { fakes, openWith, tick } from '../../../testing/setup';
import { itemState, photo, photos, stats, variantPhoto } from '../../../testing/fixtures';
import { SettingsStore } from '../../core/settings/settings.store';
import { NoticeService } from '../../shared/notices';
import { PhotosStore } from './photos.store';

const names = (s: PhotosStore) => s.visible().map((p) => p.name);

function setup() {
  const api = fakes();
  const store = TestBed.inject(PhotosStore);
  const settings = TestBed.inject(SettingsStore);
  TestBed.tick();
  return { api: api.photos, sidecar: api.sidecar, library: api.library, store, settings };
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

  it('loads scan states and preserves PhotoEntry object identity on tagging (A30)', async () => {
    const { api, sidecar, store } = setup();
    const list = photos(3);
    await openWith(api, list);
    const firstBefore = store.visible()[0];
    api.last.emit({
      kind: 'states',
      items: [itemState(list[0].id, { rating: 4, color: 'green' })],
    });
    expect(store.tagsOf(list[0].id)).toMatchObject({ rating: 4, color: 'green', rejected: false });
    expect(store.visible()[0]).toBe(firstBefore);

    // Optimistic update before backend resolves
    let finishWrite!: () => void;
    sidecar.responder = (scanId, ids, patch) =>
      new Promise((resolve) => {
        finishWrite = () =>
          resolve([
            itemState(ids[0], {
              rating: patch.rating ?? 4,
              color: patch.color === undefined ? 'green' : patch.color,
              rejected: patch.rejected ?? false,
              updatedAt: '2027-01-01T12:00:00.000Z',
            }),
          ]);
      });
    const pending = store.setRating([list[0].id], 5);
    // Synchronously updated (<16 ms) without replacing PhotoEntry
    expect(store.tagsOf(list[0].id).rating).toBe(5);
    expect(store.visible()[0]).toBe(firstBefore);
    await Promise.resolve();
    expect(store.tagsOf(list[0].id).updatedAt).toBeUndefined();
    finishWrite();
    await pending;
    expect(store.tagsOf(list[0].id).updatedAt).toBe('2027-01-01T12:00:00.000Z');
  });

  it('rolls back optimistic tags and reports an error when the backend refuses a write', async () => {
    const { api, sidecar, store } = setup();
    const notices = TestBed.inject(NoticeService);
    const list = photos(2);
    await openWith(api, list);
    api.last.emit({ kind: 'states', items: [itemState(list[0].id, { rating: 2 })] });
    sidecar.failSetTags = { code: 'read_only', message: 'read-only' };
    const p = store.setRating([list[0].id], 5);
    expect(store.tagsOf(list[0].id).rating).toBe(5);
    await p;
    expect(store.tagsOf(list[0].id).rating).toBe(2);
    expect(notices.notice()).toMatchObject({
      kind: 'error',
      text: expect.stringContaining('Read-only'),
    });
  });

  it('filters by rating, colour labels and rejected flag, and sorts by rating', async () => {
    const { api, store, settings } = setup();
    const list = photos(3);
    await openWith(api, list);
    api.last.emit({
      kind: 'states',
      items: [
        itemState(list[0].id, { rating: 2, color: 'red', rejected: false }),
        itemState(list[1].id, { rating: 5, color: 'blue', rejected: false }),
        itemState(list[2].id, { rating: 0, color: 'red', rejected: true }),
      ],
    });
    settings.set('library.sort', 'rating');
    settings.set('library.sortDesc', true);
    TestBed.tick();
    expect(names(store)).toEqual(['IMG_0002.jpg', 'IMG_0001.jpg', 'IMG_0003.jpg']);

    store.minRating.set(2);
    expect(names(store)).toEqual(['IMG_0002.jpg', 'IMG_0001.jpg']);
    expect(store.folders()).toEqual([]);

    store.toggleColorFilter('red');
    expect(names(store)).toEqual(['IMG_0001.jpg']);

    store.clearFilter();
    expect(names(store)).toEqual(['IMG_0002.jpg', 'IMG_0001.jpg', 'IMG_0003.jpg']);

    store.rejectedFilter.set('hide');
    expect(names(store)).toEqual(['IMG_0002.jpg', 'IMG_0001.jpg']);
    store.rejectedFilter.set('only');
    expect(names(store)).toEqual(['IMG_0003.jpg']);
  });

  it('creates, renames and deletes variants without rescanning, sharing original metadata and preserving object identity', async () => {
    const { api, sidecar, store, settings } = setup();
    const a = photo('a.arw');
    const b = photo('b.arw');
    await openWith(api, [a, b]);
    const aBefore = store.visible()[0];

    // Populate metadata on the original via justified mode
    settings.set('grid.justified', true);
    TestBed.tick();
    api.metaRuns[0].emit({
      kind: 'items',
      items: [{ id: a.id, meta: { width: 6000, height: 4000, takenMs: 1234 } }],
    });
    api.metaRuns[0].emit({ kind: 'done', cancelled: false });

    const created = await store.createVariant(a.id, null, 'S/W');
    expect(created).not.toBeNull();
    expect(created!.variant).toBe('01');
    expect(store.visible().map((p) => p.id)).toEqual([a.id, created!.id, b.id]);
    expect(store.visible()[0]).toBe(aBefore);
    expect(store.cursor()).toBe(created!.id);
    // Variant inherits original EXIF/dimensions via metaOf fallback
    expect(store.metaOf(created!.id)).toEqual({ width: 6000, height: 4000, takenMs: 1234 });

    // Rename preserves PhotoEntry object identity (A30)
    const variantRef = store.visible()[1];
    expect(await store.renameVariant(created!.id, 'Warm B&W')).toBe(true);
    expect(store.visible()[1]).toBe(variantRef);
    expect(store.variantLabelOf(variantRef)).toBe('Warm B&W');
    // Clearing label returns undefined (does not fall back to stale entry.variantLabel)
    expect(await store.renameVariant(created!.id, '')).toBe(true);
    expect(store.variantLabelOf(variantRef)).toBeUndefined();

    // Stacking collapses base + variants and toggleStack expands/collapses
    settings.set('grid.stackVariants', true);
    expect(store.visible().map((p) => p.id)).toEqual([a.id, b.id]);
    expect(store.stackOf(a.id)).toEqual({ total: 2, extra: 1, expanded: false });
    store.toggleStack(a.sourceId);
    expect(store.visible().map((p) => p.id)).toEqual([a.id, created!.id, b.id]);
    expect(store.stackOf(a.id)).toEqual({ total: 2, extra: 1, expanded: true });

    // Deleting a base photo is refused
    expect(await store.deleteVariant(a.id)).toBe(false);
    expect(sidecar.deleteCalls).toHaveLength(0);

    // Deleting the variant moves cursor back to its base original
    store.setCursor(created!.id);
    expect(await store.deleteVariant(created!.id)).toBe(true);
    expect(store.visible().map((p) => p.id)).toEqual([a.id, b.id]);
    expect(store.cursor()).toBe(a.id);
  });

  it('re-sorts filtered orphan variants by their own rating when base is filtered out', async () => {
    const { api, store, settings } = setup();
    const a = photo('a.jpg');
    const a01 = variantPhoto(a, '01');
    const b = photo('b.jpg');
    await openWith(api, [a, a01, b]);
    api.last.emit({
      kind: 'states',
      items: [
        itemState(a.id, { rating: 1 }),
        itemState(a01.id, { rating: 5 }),
        itemState(b.id, { rating: 4 }),
      ],
    });
    settings.set('library.sort', 'rating');
    settings.set('library.sortDesc', true);
    TestBed.tick();
    // Unfiltered: a01 stays glued after a (1★), behind b (4★)
    expect(store.visible().map((p) => p.id)).toEqual([b.id, a.id, a01.id]);
    // Filtered to >= 4★: a is excluded, so a01 (5★) sorts ahead of b (4★)
    store.minRating.set(4);
    expect(store.visible().map((p) => p.id)).toEqual([a01.id, b.id]);
  });

  it('tracks editHash via editHashOf/applyEditState and bumps editedVersion only on editHash changes', async () => {
    const { api, store } = setup();
    const a = photo('a.jpg', { editHash: 'initial12345' });
    const b = photo('b.jpg');
    await openWith(api, [a, b]);
    const aRef = store.visible()[0];
    const bRef = store.visible()[1];

    expect(store.editHashOf(a.id)).toBe('initial12345');
    expect(store.editHashOf(b.id)).toBeNull();
    const v0 = store.editedVersion();

    // Tagging (optimistic + backend reply) preserves entry editHash and does NOT bump editedVersion
    await store.setRating([a.id, b.id], 4);
    expect(store.editHashOf(a.id)).toBe('initial12345');
    expect(store.editHashOf(b.id)).toBeNull();
    expect(store.editedVersion()).toBe(v0);

    // ScanEvent::States with only tags does NOT bump editedVersion
    api.last.emit({ kind: 'states', items: [itemState(b.id, { color: 'green' })] });
    expect(store.editedVersion()).toBe(v0);

    // ScanEvent::States with a new editHash DOES bump editedVersion without replacing PhotoEntry
    api.last.emit({
      kind: 'states',
      items: [itemState(b.id, { color: 'green' }, { editHash: 'hash00000001', opCount: 1 })],
    });
    expect(store.editHashOf(b.id)).toBe('hash00000001');
    expect(store.editedVersion()).toBe(v0 + 1);
    expect(store.visible()[1]).toBe(bRef);

    // applyEditState updates editHash & opCount immediately without replacing PhotoEntry (A30)
    const v1 = store.editedVersion();
    store.applyEditState(b.id, 'hash00000002', 3);
    expect(store.editHashOf(b.id)).toBe('hash00000002');
    expect(store.stateOf(b.id)).toMatchObject({
      editHash: 'hash00000002',
      opCount: 3,
      tags: { color: 'green' },
    });
    expect(store.editedVersion()).toBe(v1 + 1);
    expect(store.visible()[1]).toBe(bRef);

    // Re-applying the same editHash does NOT bump editedVersion
    store.applyEditState(b.id, 'hash00000002', 2);
    expect(store.stateOf(b.id).opCount).toBe(2);
    expect(store.editedVersion()).toBe(v1 + 1);

    // Clearing editHash on a photo whose PhotoEntry had an initial editHash returns null (not stale entry)
    store.applyEditState(a.id, null, 0);
    expect(store.editHashOf(a.id)).toBeNull();
    expect(store.stateOf(a.id).editHash).toBeUndefined();
    expect(store.editedVersion()).toBe(v1 + 2);
    expect(store.visible()[0]).toBe(aRef);
  });

  it('bumps editedVersion on reopen() when sidecar editHash changes on disk', async () => {
    const { api, store } = setup();
    const a = photo('a.jpg');
    await openWith(api, [a]);
    const v0 = store.editedVersion();

    await store.reopen();
    api.last.emit({ kind: 'batch', photos: [photo('a.jpg')] });
    api.last.emit({
      kind: 'states',
      items: [itemState(a.id, {}, { editHash: 'diskedit1234', opCount: 1 })],
    });
    api.last.emit({ kind: 'done', scannedAt: 2, stats: stats({ photos: 1 }) });
    expect(store.editHashOf(a.id)).toBe('diskedit1234');
    expect(store.editedVersion()).toBe(v0 + 1);

    // Reopening again after sidecar removal clears editHash and bumps editedVersion
    await store.reopen();
    api.last.emit({ kind: 'batch', photos: [photo('a.jpg')] });
    api.last.emit({ kind: 'done', scannedAt: 3, stats: stats({ photos: 1 }) });
    expect(store.editHashOf(a.id)).toBeNull();
    expect(store.editedVersion()).toBe(v0 + 2);
  });
});
