import { TestBed } from '@angular/core/testing';
import { photoInfo, photos } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { PhotosStore } from '../photos/photos.store';
import { INFO_DELAY_MS, PhotoInfoStore } from './photo-info.store';

describe('PhotoInfoStore', () => {
  async function setup() {
    const api = fakes();
    const spy = vi
      .spyOn(api.photos, 'info')
      .mockImplementation((_, id) => Promise.resolve(photoInfo({ location: id })));
    const store = TestBed.inject(PhotoInfoStore);
    const list = TestBed.inject(PhotosStore);
    await openWith(api.photos, photos(5));
    const settle = async () => {
      TestBed.tick();
      await tick(INFO_DELAY_MS + 30);
    };
    return { store, list, spy, settle };
  }

  it('reads the photo the cursor rests on, not the ones it passes', async () => {
    const { store, list, spy, settle } = await setup();
    for (const p of list.visible()) {
      list.setCursor(p.id);
      TestBed.tick();
    }
    expect(store.info()).toBeNull();
    await settle();
    expect(spy.mock.calls.map((c) => c[1])).toEqual(['id-IMG_0005.jpg']);
    expect(store.info()?.location).toBe('id-IMG_0005.jpg');
  });

  it('knows a photo it has read before at once', async () => {
    const { store, list, spy, settle } = await setup();
    const [a, b] = list.visible();
    for (const p of [a, b, a]) {
      list.setCursor(p.id);
      await settle();
    }
    expect(spy).toHaveBeenCalledTimes(2);
    expect(store.info()?.location).toBe(a.id);
  });

  it('never shows the answer or the failure of another photo', async () => {
    const { store, list, spy, settle } = await setup();
    const [a, b] = list.visible();
    let answer: () => void = () => undefined;
    spy.mockImplementationOnce(
      () => new Promise((_, reject) => (answer = () => reject({ code: 'io', message: '' }))),
    );
    list.setCursor(a.id);
    await settle();
    list.setCursor(b.id);
    TestBed.tick();
    answer();
    await tick();
    expect(store.error()).toBeNull();
    expect(store.info()).toBeNull();
    await settle();
    expect(store.info()?.location).toBe(b.id);
  });
});
