import { TestBed } from '@angular/core/testing';
import { photos, ref } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { SettingsStore } from '../../core/settings/settings.store';
import { PhotosStore } from '../photos/photos.store';
import { LibraryStore } from './library.store';

function setup() {
  const api = fakes();
  return {
    api,
    store: TestBed.inject(LibraryStore),
    photos: TestBed.inject(PhotosStore),
    settings: TestBed.inject(SettingsStore),
  };
}
const opens = (api: ReturnType<typeof fakes>) =>
  api.photos.calls.filter((c) => c.startsWith('open')).map((c) => c.slice(5));

describe('LibraryStore', () => {
  it('opens the folder of the last session, else the first root', async () => {
    const { api, store, settings } = setup();
    await store.init();
    expect(opens(api)).toEqual(['/photos']);
    expect(settings.get('library.lastFolder')).toBe('/photos');
  });

  it('falls back to the root when the last folder is gone, and Back does not lead there', async () => {
    const { api, store, settings } = setup();
    settings.set('library.lastFolder', '/photos/gone');
    api.photos.failOpen = { code: 'not_found', message: '' };
    const open = api.photos.open.bind(api.photos);
    vi.spyOn(api.photos, 'open').mockImplementation((path, ...rest) => {
      api.photos.failOpen = path === '/photos/gone' ? { code: 'not_found', message: '' } : null;
      return open(path, ...rest);
    });
    await store.init();
    expect(store.path()).toBe('/photos');
    expect(store.canBack()).toBe(false);
  });

  it('goes back and forward and returns the cursor of the visit', async () => {
    const { api, store, photos: p } = setup();
    await openWith(api.photos, photos(3));
    p.setCursor('id-IMG_0003.jpg');
    expect(p.cursor()).toBe('id-IMG_0003.jpg');
    await store.open('/photos/2025');
    expect([store.canBack(), store.canForward()]).toEqual([true, false]);
    await store.back();
    api.photos.last.finish(photos(3));
    expect(p.cursor()).toBe('id-IMG_0003.jpg');
    await store.forward();
    expect(store.path()).toBe('/photos/2025');
    // a new way cuts the old one off
    await store.back();
    await store.open('/photos/2024');
    expect(store.canForward()).toBe(false);
  });

  it('goes up with the cursor on the folder it came from', async () => {
    const { api, store, photos: p } = setup();
    await store.init();
    await store.open('/photos/2025');
    expect(store.canUp()).toBe(true);
    await store.up();
    api.photos.last.finish(photos(1));
    await tick();
    expect(p.current()).toMatchObject({ path: '/photos/2025' });
  });

  it('another start folder begins a new way; cancelling changes nothing', async () => {
    const { api, store } = setup();
    api.library.state = { ...api.library.state, canPick: true };
    await store.init();
    expect(await store.pick()).toBe(true);
    expect(store.path()).toBe('/photos');
    api.library.picked = {
      roots: [ref('/other')],
      recent: [],
      canPick: true,
      capabilities: { writable: true, canPick: true, canExportToFolder: true },
    };
    await store.pick();
    expect([store.path(), store.canBack()]).toEqual(['/other', false]);
    api.library.failPick = { code: 'overlaps_app_data', message: '' };
    await store.pick();
    expect(store.error()?.code).toBe('overlaps_app_data');
    expect(store.path()).toBe('/other');
  });

  it('a host without a folder dialog says so', async () => {
    const { store } = setup();
    await store.init();
    expect(await store.pick()).toBe(false);
  });
});
