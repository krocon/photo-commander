import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { ViewerStore } from './viewer.store';

async function setup() {
  const api = fakes().photos;
  const store = TestBed.inject(ViewerStore);
  await openWith(api, photos(3));
  store.show('id-IMG_0001.jpg');
  store.stage.set({ width: 1000, height: 800 });
  store.picture.set({ size: { width: 4000, height: 2000 }, exact: true });
  TestBed.tick();
  return { api, store, list: TestBed.inject(PhotosStore) };
}

describe('ViewerStore', () => {
  it('opens at a photo; without one it stays shut', async () => {
    const api = fakes().photos;
    const store = TestBed.inject(ViewerStore);
    expect(store.show()).toBe(false);
    await openWith(api, photos(2));
    expect(store.show()).toBe(true);
    expect([store.open(), store.photo()?.name]).toEqual([true, 'IMG_0001.jpg']);
    store.close();
    expect(store.open()).toBe(false);
  });

  it('fit is no zoom; toggling goes to 100 % at a point and back', async () => {
    const { store } = await setup();
    expect([store.zoomed(), store.percent()]).toEqual([false, 25]);
    store.toggleActual({ x: 100, y: 0 });
    expect([store.zoomed(), store.percent(), store.actual()]).toEqual([true, 100, true]);
    expect(store.position()).toEqual({ x: -300, y: 0 });
    store.toggleActual();
    expect([store.zoomed(), store.percent()]).toEqual([false, 25]);
    // from any other zoom it goes to 100 % first
    store.step(1);
    expect(store.percent()).toBe(33);
    store.toggleActual();
    expect(store.percent()).toBe(100);
    store.fit();
    expect(store.zoomed()).toBe(false);
  });

  it('zooming out ends at fit, whatever the stage is then', async () => {
    const { store } = await setup();
    store.step(1);
    store.step(-1);
    expect(store.zoomed()).toBe(false);
    store.stage.set({ width: 2000, height: 1600 });
    expect(store.percent()).toBe(50);
    store.zoomBy(0.1, { x: 0, y: 0 });
    expect(store.percent()).toBe(50);
    store.zoomBy(100, { x: 0, y: 0 });
    expect(store.percent()).toBe(400);
  });

  it('a photo of unknown size fills the stage but has no zoom', async () => {
    const { store } = await setup();
    store.picture.set({ size: { width: 512 * 1024, height: 256 * 1024 }, exact: false });
    expect(store.placement()).toMatchObject({ width: 1000, height: 500 });
    store.step(1);
    expect([store.zoomed(), store.percent()]).toEqual([false, null]);
  });

  it('100 % asked for too early comes as soon as the size is known, for this photo only', async () => {
    const { store, list } = await setup();
    const exact = { size: { width: 4000, height: 2000 }, exact: true };
    store.picture.set({ ...exact, exact: false });
    store.toggleActual({ x: 100, y: 0 });
    TestBed.tick();
    expect(store.zoomed()).toBe(false);
    store.picture.set(exact);
    TestBed.tick();
    expect([store.percent(), store.position()]).toEqual([100, { x: -300, y: 0 }]);
    store.picture.set({ ...exact, exact: false });
    store.fit();
    store.toggleActual();
    list.step(1);
    store.picture.set(exact);
    TestBed.tick();
    expect(store.zoomed()).toBe(false);
  });

  it('looking around stops at the edge, also when the stage grows', async () => {
    const { store } = await setup();
    store.toggleActual();
    store.look(1, 0);
    expect(store.position()).toEqual({ x: -100, y: 0 });
    for (let i = 0; i < 30; i++) store.look(1, 1);
    expect(store.position()).toEqual({ x: -1500, y: -600 });
    store.stage.set({ width: 3000, height: 800 });
    expect(store.position()).toEqual({ x: -500, y: -600 });
  });

  it('the next photo starts at fit; a rotation is remembered until the folder changes', async () => {
    const { api, store, list } = await setup();
    store.rotate(1);
    expect([store.rotation(), store.percent()]).toEqual([90, 20]);
    store.toggleActual();
    list.step(1);
    expect([store.zoomed(), store.rotation()]).toEqual([false, 0]);
    list.step(-1);
    expect([store.zoomed(), store.rotation()]).toEqual([false, 90]);
    // read again it is still the same folder
    await list.reopen();
    api.last.finish(photos(3));
    TestBed.tick();
    expect(store.rotation()).toBe(90);
    await TestBed.inject(LibraryStore).open('/photos/2025');
    TestBed.tick();
    api.last.finish(photos(3));
    store.show('id-IMG_0001.jpg');
    expect(store.rotation()).toBe(0);
  });

  it('closing ends the slide show and the zoom', async () => {
    const { store } = await setup();
    store.playing.set(true);
    store.toggleActual();
    store.close();
    store.show();
    expect([store.playing(), store.zoomed()]).toEqual([false, false]);
  });

  it('focusNormalizedAtActual pans between multiple eyes without dropping back to fit (E49)', async () => {
    const { store } = await setup();
    store.focusNormalizedAtActual(0.25, 0.3);
    expect(store.actual()).toBe(true);
    const firstPan = store.position();
    store.focusNormalizedAtActual(0.75, 0.4);
    expect(store.actual()).toBe(true);
    expect(store.position()).not.toEqual(firstPan);
  });

  it('carries face-follow zoom into the next photo when enabled at 100 % (E49)', async () => {
    const { store, list } = await setup();
    store.toggleFaceFollow();
    expect(store.faceFollow()).toBe(true);
    store.focusNormalizedAtActual(0.4, 0.35);
    expect(store.zoomed()).toBe(true);

    list.step(1);
    expect(store.faceFollowPending()).toBe(true);
    store.focusNormalizedAtActual(0.65, 0.42);
    expect(store.faceFollowPending()).toBe(false);
    expect(store.actual()).toBe(true);
  });
});
