import { TestBed } from '@angular/core/testing';
import { photo, photos, variantPhoto } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { ActionService } from '../../core/actions/action.service';
import { ACTIONS } from '../../core/actions/action-catalog';
import { Host } from '../../core/backend/host';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { NoticeService } from '../../shared/notices';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { LayoutStore } from './layout.store';
import { ViewActions } from './view-actions';

async function setup(host: Host = 'web') {
  const api = fakes({ host });
  TestBed.inject(ViewActions).register();
  const actions = TestBed.inject(ActionService);
  return {
    api,
    actions,
    run: (id: string) => actions.run(id),
    layout: TestBed.inject(LayoutStore),
    store: TestBed.inject(PhotosStore),
    settings: TestBed.inject(SettingsStore),
    viewer: TestBed.inject(ViewerStore),
  };
}

describe('ViewActions', () => {
  it('knows every global action of its host', async () => {
    const missing = async (host: Host) => {
      const { actions } = await setup(host);
      return ACTIONS.filter((a) => a.context === 'global' && !a.builtin)
        .map((a) => a.id)
        .filter((id) => !actions.available(id));
    };
    const elsewhere = ['app.focusMenu'];
    expect((await missing('web')).sort()).toEqual(
      [...elsewhere, 'app.quit', 'photo.openExternal', 'photo.reveal'].sort(),
    );
    TestBed.resetTestingModule();
    expect((await missing('desktop')).sort()).toEqual([...elsewhere, 'photo.download'].sort());
  });

  it('Esc goes back one step at a time and leaves the search for last', async () => {
    const { api, run, actions, store, viewer, layout } = await setup();
    await openWith(api.photos, photos(3));
    expect(actions.enabled('app.escape')).toBe(false);
    store.query.set('IMG');
    layout.toggleFocusMode();
    viewer.show();
    run('app.escape');
    expect(viewer.open()).toBe(false);
    run('app.escape');
    expect([layout.focusMode(), store.query()]).toEqual([false, 'IMG']);
    run('app.escape');
    expect(store.query()).toBe('');
  });

  it('a panel somebody asks for ends the focus mode; both are settings', async () => {
    const { run, layout, settings } = await setup();
    expect(layout.sidebar()).toBe(true);
    run('view.focusMode');
    expect(layout.sidebar()).toBe(false);
    run('view.sidebar');
    expect([layout.sidebar(), layout.focusMode()]).toEqual([true, false]);
    run('view.sidebar');
    expect(settings.get('layout.sidebar')).toBe(false);
  });

  it('in a narrow window panels lie over the grid and are not remembered', async () => {
    const { run, layout, settings } = await setup();
    const before = settings.get('layout.inspector');
    layout.narrow.set(true);
    run('view.inspector');
    expect([layout.overlay(), layout.sidebar()]).toEqual(['inspector', false]);
    run('app.escape');
    expect(layout.overlay()).toBeNull();
    expect(settings.get('layout.inspector')).toBe(before);
  });

  it('works on the photo with the cursor, and says why something failed', async () => {
    const { api, run, actions, store } = await setup('desktop');
    expect(actions.enabled('photo.reveal')).toBe(false);
    await openWith(api.photos, photos(2));
    store.setCursor('id-IMG_0002.jpg');
    const reveal = vi.spyOn(api.photos, 'reveal').mockResolvedValue(undefined);
    run('photo.reveal');
    await tick();
    expect(reveal).toHaveBeenCalledWith(store.opened()!.scanId, 'id-IMG_0002.jpg');
  });

  it('shows our folder list where the host has no dialog', async () => {
    const { run } = await setup();
    await TestBed.inject(LibraryStore).init();
    run('folder.pick');
    await tick();
    expect(TestBed.inject(DialogService).open()).toBe('folderPicker');
  });

  it('enables tagging only when writable and supports auto-advance and Shift+advance', async () => {
    const { api, run, actions, store, settings } = await setup('desktop');
    const library = TestBed.inject(LibraryStore);
    await openWith(api.photos, photos(3));
    store.setCursor('id-IMG_0001.jpg');
    // Before library capabilities are loaded, tagging is disabled (fail-closed)
    expect(actions.enabled('tag.rating.4')).toBe(false);
    // Writable library enables tagging
    library.state.set(api.library.state);
    expect(actions.enabled('tag.rating.4')).toBe(true);

    run('tag.rating.4');
    expect(store.tagsOf('id-IMG_0001.jpg').rating).toBe(4);
    expect(store.currentPhoto()?.id).toBe('id-IMG_0001.jpg');

    // Shift variant advances even when tagging.autoAdvance is false
    run('tag.color.green.advance');
    expect(store.tagsOf('id-IMG_0001.jpg').color).toBe('green');
    expect(store.currentPhoto()?.id).toBe('id-IMG_0002.jpg');

    // Setting tagging.autoAdvance advances on plain tag actions
    settings.set('tagging.autoAdvance', true);
    run('tag.rating.5');
    expect(store.tagsOf('id-IMG_0002.jpg').rating).toBe(5);
    expect(store.currentPhoto()?.id).toBe('id-IMG_0003.jpg');

    // No double-skip when hiding rejected and rejecting the current photo
    store.setCursor('id-IMG_0001.jpg');
    store.rejectedFilter.set('hide');
    run('tag.rejected.advance');
    expect(store.currentPhoto()?.id).toBe('id-IMG_0002.jpg');
  });

  it('clears multi-selection on Esc before clearing filters and batch-tags selected photos in one call', async () => {
    const { api, run, store } = await setup('desktop');
    const library = TestBed.inject(LibraryStore);
    const selection = TestBed.inject(SelectionStore);
    const notices = TestBed.inject(NoticeService);
    const list = photos(5);
    await openWith(api.photos, list);
    library.state.set(api.library.state);
    store.query.set('IMG');
    selection.selectRange(
      list.map((p) => p.id),
      list[2].id,
      list[0].id,
    );

    // Batch-tag all 3 selected photos in ONE set_tags call
    run('tag.rating.5');
    await tick();
    expect(api.sidecar.calls).toHaveLength(1);
    expect(api.sidecar.calls[0].photoIds).toEqual(list.slice(0, 3).map((p) => p.id));
    expect(api.sidecar.calls[0].patch).toEqual({ rating: 5 });
    expect(notices.notice()?.text).toBe('3 photos rated 5 stars.');

    run('tag.color.blue');
    await tick();
    expect(notices.notice()?.text).toBe('3 photos labelled Blue.');

    run('tag.rejected');
    await tick();
    expect(notices.notice()?.text).toBe('3 photos marked as rejected.');

    // Esc clears selection FIRST, leaving the filter intact
    run('app.escape');
    expect(selection.count()).toBe(0);
    expect(store.query()).toBe('IMG');
    // Second Esc clears filter
    run('app.escape');
    expect(store.query()).toBe('');
  });

  it('supports variant actions and stacking toggle', async () => {
    const { api, run, actions, store, settings } = await setup('desktop');
    const library = TestBed.inject(LibraryStore);
    const base = photo('a.arw');
    const v01 = variantPhoto(base, '01');
    await openWith(api.photos, [base, v01]);
    library.state.set(api.library.state);

    // Stack variants toggle
    expect(settings.get('grid.stackVariants')).toBe(false);
    run('grid.stackVariants');
    expect(settings.get('grid.stackVariants')).toBe(true);
    run('grid.stackVariants');
    expect(settings.get('grid.stackVariants')).toBe(false);

    // Base photo: create/duplicate enabled, rename/delete disabled
    store.setCursor(base.id);
    expect(actions.enabled('photo.createVariant')).toBe(true);
    expect(actions.enabled('photo.duplicateVariant')).toBe(true);
    expect(actions.enabled('photo.renameVariant')).toBe(false);
    expect(actions.enabled('photo.deleteVariant')).toBe(false);

    // Variant: rename/delete enabled and open their dialogs
    store.setCursor(v01.id);
    expect(actions.enabled('photo.renameVariant')).toBe(true);
    expect(actions.enabled('photo.deleteVariant')).toBe(true);
    run('photo.renameVariant');
    expect(TestBed.inject(DialogService).open()).toBe('renameVariant');
    run('photo.deleteVariant');
    expect(TestBed.inject(DialogService).open()).toBe('deleteVariant');

    // Duplicate creates a new variant copying from v01
    run('photo.duplicateVariant');
    await tick();
    expect(api.sidecar.createCalls).toEqual([
      { scanId: 'scan-1', sourcePhotoId: base.sourceId, fromPhotoId: v01.id, label: null },
    ]);
  });
});
