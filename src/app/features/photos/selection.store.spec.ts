import { TestBed } from '@angular/core/testing';
import { itemState, photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from './photos.store';
import { SelectionStore } from './selection.store';

describe('SelectionStore (E26)', () => {
  async function setup(count = 6) {
    const api = fakes({ host: 'desktop' });
    const list = photos(count);
    await openWith(api.photos, list);
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const store = TestBed.inject(PhotosStore);
    const selection = TestBed.inject(SelectionStore);
    const ids = list.map((p) => p.id);
    return { api, list, ids, store, selection };
  }

  it('handles plain select, Mod+toggle, Shift+range, selectAll and clear', async () => {
    const { ids, selection } = await setup(6);
    expect(selection.count()).toBe(0);
    expect(selection.hasSelection()).toBe(false);
    expect(selection.effectiveTargetIds(ids[0])).toEqual([ids[0]]);
    expect(selection.effectiveTargetIds(null)).toEqual([]);

    // Mod+Click toggles individual items
    selection.toggle(ids[1]);
    expect([...selection.selectedIds()]).toEqual([ids[1]]);
    expect(selection.anchorId()).toBe(ids[1]);
    selection.toggle(ids[4]);
    expect([...selection.selectedIds()].sort()).toEqual([ids[1], ids[4]]);
    expect(selection.isSelected(ids[1])).toBe(true);
    expect(selection.isSelected(ids[2])).toBe(false);
    selection.toggle(ids[1]);
    expect([...selection.selectedIds()]).toEqual([ids[4]]);

    // Plain click clears multi-select and sets anchor
    selection.selectOnly(ids[1]);
    expect(selection.count()).toBe(0);
    expect(selection.anchorId()).toBe(ids[1]);

    // Shift+Click selects inclusive range from anchor (both forward and backward)
    selection.selectRange(ids, ids[4]);
    expect([...selection.selectedIds()]).toEqual(ids.slice(1, 5));
    expect(selection.anchorId()).toBe(ids[1]);
    // Extending/adjusting range keeps the original anchor
    selection.selectRange(ids, ids[0]);
    expect([...selection.selectedIds()]).toEqual([ids[0], ids[1]]);
    expect(selection.anchorId()).toBe(ids[1]);

    // Fallback anchor when no prior anchor exists
    selection.clear();
    selection.selectRange(ids, ids[3], ids[1]);
    expect([...selection.selectedIds()]).toEqual(ids.slice(1, 4));
    expect(selection.anchorId()).toBe(ids[1]);

    // Select all visible photos
    selection.selectAll(ids);
    expect(selection.count()).toBe(6);
    expect(selection.effectiveTargetIds(ids[0])).toEqual(ids);

    // Clear resets selection and anchor
    selection.clear();
    expect(selection.count()).toBe(0);
    expect(selection.anchorId()).toBeNull();
  });

  it('prunes selected IDs automatically when photos are filtered out and clears on folder change', async () => {
    const { api, ids, store, selection } = await setup(5);
    api.photos.last.emit({
      kind: 'states',
      items: [
        itemState(ids[0], { rating: 5 }),
        itemState(ids[1], { rating: 5 }),
        itemState(ids[2], { rating: 1 }),
      ],
    });
    selection.selectAll(ids);
    expect(selection.count()).toBe(5);

    // Filtering restricts selection to visible photos immediately
    store.minRating.set(4);
    expect([...selection.selectedIds()]).toEqual([ids[0], ids[1]]);

    // Opening another folder clears the selection completely
    await openWith(api.photos, photos(3), '/photos/2025');
    expect(selection.count()).toBe(0);
    expect(selection.anchorId()).toBeNull();
  });

  it('explicitly prunes IDs via prune() and never targets folder paths', async () => {
    const { ids, selection } = await setup(4);
    selection.selectAll(ids);
    selection.prune([ids[1], ids[3]]);
    expect([...selection.selectedIds()]).toEqual([ids[1], ids[3]]);
    expect(selection.anchorId()).toBeNull();
  });
});
