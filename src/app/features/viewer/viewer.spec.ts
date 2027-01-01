import { TestBed } from '@angular/core/testing';
import { itemState, photo, photoInfo, photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { ActionService } from '../../core/actions/action.service';
import { Host } from '../../core/backend/host';
import { PhotoEntry } from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { NoticeService } from '../../shared/notices';
import { LibraryStore } from '../library/library.store';
import { ContextMenuService } from '../menus/context-menu.service';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewActions } from '../shell/view-actions';
import { EditorStore } from '../editor/editor.store';
import { DOUBLE_MS } from './gestures';
import { IDLE_MS, Viewer } from './viewer';
import { CREATE_IMAGE, DEVELOP_MS, HURRY_MS, SETTLE_MS } from './viewer-images';
import { ViewerStore } from './viewer.store';

/** Images that load when the test says so. */
class Images {
  readonly made: HTMLImageElement[] = [];
  readonly create = () => {
    const img = document.createElement('img');
    this.made.push(img);
    return img;
  };

  /** What is being loaded, or was, without the version: `photo/scan-1.id-a.jpg.2560`. */
  get addresses(): string[] {
    return this.made.map((i) => i.getAttribute('src') ?? '').filter(Boolean);
  }

  /** Addresses of sharp images only, short: `IMG_0001 2560`. */
  get sharp(): string[] {
    return this.addresses
      .map((a) => /^photo\/scan-\d+\.id-(.+)\.(?:jpg|arw)\.(\d+s?)/.exec(a))
      .flatMap((m) => (m ? [`${m[1]} ${m[2]}`] : []));
  }

  load(part: string, width: number, height: number): void {
    for (const img of this.find(part)) {
      Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true });
      Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true });
      img.dispatchEvent(new Event('load'));
    }
    TestBed.tick();
  }

  fail(part: string): void {
    this.find(part).forEach((img) => img.dispatchEvent(new Event('error')));
    TestBed.tick();
  }

  private find(part: string): HTMLImageElement[] {
    const found = this.made.filter((i) => i.getAttribute('src')?.includes(part));
    if (found.length === 0) throw new Error(`nobody loads ${part}: ${this.addresses.join(', ')}`);
    return found;
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** Time goes by, and Angular follows. */
async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  TestBed.tick();
}

async function setup(
  list: PhotoEntry[] = photos(6),
  start = list[0].id,
  host: Host = 'web',
  stagePx = { width: 1000, height: 800 },
) {
  const images = new Images();
  const api = fakes({ host, providers: [{ provide: CREATE_IMAGE, useValue: images.create }] });
  await openWith(api.photos, list);
  const viewer = TestBed.inject(ViewerStore);
  viewer.show(start);
  TestBed.inject(ViewActions).register();
  const fixture = TestBed.createComponent(Viewer);
  const el = fixture.nativeElement as HTMLElement;
  document.body.append(el);
  TestBed.tick();
  // jsdom lays nothing out
  viewer.stage.set(stagePx);
  await pass(0);
  const stage = el.querySelector('app-viewer-stage') as HTMLElement;
  const actions = TestBed.inject(ActionService);
  const store = TestBed.inject(PhotosStore);
  const pointer = (type: string, x: number, y: number, init: PointerEventInit = {}) =>
    stage.dispatchEvent(
      new PointerEvent(type, {
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        buttons: type === 'pointermove' ? 1 : 0,
        bubbles: true,
        cancelable: true,
        ...init,
      }),
    );
  return {
    api,
    images,
    viewer,
    el,
    stage,
    actions,
    store,
    settings: TestBed.inject(SettingsStore),
    notices: TestBed.inject(NoticeService),
    layout: TestBed.inject(LayoutStore),
    fixture,
    pointer,
    /** Down, over all points, up at the last one. */
    drag: (points: [number, number][], init: PointerEventInit = {}) => {
      pointer('pointerdown', ...points[0], init);
      points.slice(1).forEach((p) => pointer('pointermove', ...p, init));
      pointer('pointerup', ...points[points.length - 1], init);
      TestBed.tick();
    },
    run: (id: string) => {
      const ran = actions.run(id);
      TestBed.tick();
      return ran;
    },
    name: () => store.currentPhoto()?.name,
    shown: () => [...el.querySelectorAll<HTMLImageElement>('.picture img')],
  };
}

const TOUCH: PointerEventInit = { pointerType: 'touch' };

describe('Viewer: images', () => {
  it('shows the thumbnail at once and lays the sharp image over it', async () => {
    const { images, shown } = await setup();
    expect(images.addresses[0]).toBe('thumb/scan-1.id-IMG_0001.jpg.256?v=1700000000000-1000');
    expect(images.sharp).toEqual(['IMG_0001 1600']);
    expect(shown()).toEqual([]);
    images.load('thumb/scan-1.id-IMG_0001', 256, 171);
    expect(shown().map((i) => i.alt)).toEqual(['IMG_0001.jpg']);
    images.load('photo/scan-1.id-IMG_0001', 1600, 1067);
    expect(shown().map((i) => [i.alt, i.className])).toEqual([
      ['', ''],
      ['IMG_0001.jpg', 'appear'],
    ]);
  });

  it('loads the neighbours only after the photo itself', async () => {
    const { images } = await setup(photos(9), 'id-IMG_0004.jpg');
    expect(images.sharp).toEqual(['IMG_0004 1600']);
    images.load('photo/scan-1.id-IMG_0004', 1600, 1067);
    expect(images.sharp).toEqual([
      'IMG_0004 1600',
      'IMG_0005 1600',
      'IMG_0003 1600',
      'IMG_0006 1600',
    ]);
  });

  it('a late image never appears under the name of the next photo', async () => {
    const { images, run, shown } = await setup();
    const late = images.made.find((i) => i.src.includes('photo/scan-1.id-IMG_0001'))!;
    run('viewer.next');
    run('viewer.next');
    Object.defineProperty(late, 'naturalWidth', { value: 1600 });
    late.dispatchEvent(new Event('load'));
    TestBed.tick();
    expect(shown()).toEqual([]);
    images.load('thumb/scan-1.id-IMG_0003', 256, 171);
    expect(shown().map((i) => i.src)).toEqual([expect.stringContaining('IMG_0003')]);
  });

  it('waits for the decoded image and ignores one that was given up meanwhile', async () => {
    const { images, run, shown, viewer } = await setup();
    let decoded: () => void = () => undefined;
    const img = images.made.find((i) => i.src.includes('photo/scan-1.id-IMG_0001'))!;
    img.decode = () => new Promise<void>((r) => (decoded = r));
    images.load('photo/scan-1.id-IMG_0001', 1600, 1067);
    expect(shown()).toEqual([]);
    decoded();
    await pass(0);
    expect(shown()).toEqual([img]);
    for (let i = 0; i < 4; i++) run('viewer.next');
    // far away now: its memory is free again
    expect(img.hasAttribute('src')).toBe(false);
    expect(viewer.photo()?.name).toBe('IMG_0005.jpg');
  });

  it('a held key loads thumbnails only, the sharp image comes when it is let go', async () => {
    const { images, run } = await setup(photos(40));
    for (let i = 0; i < 20; i++) {
      run('viewer.right');
      await pass(40);
    }
    // the first press may be a single one
    expect(images.sharp.filter((s) => s !== 'IMG_0002 1600')).toEqual([]);
    expect(images.addresses.some((a) => a.startsWith('thumb/scan-1.id-IMG_0021'))).toBe(true);
    await pass(SETTLE_MS);
    expect(images.sharp).toEqual(['IMG_0021 1600']);
    // no more than the few around it are alive
    expect(images.addresses.length).toBeLessThan(12);
  });

  it('beyond the loaded pixels it takes the full resolution, without a jump', async () => {
    const { images, api, viewer, run, shown } = await setup();
    await pass(200);
    expect(api.photos.calls).toContain('info scan-1 id-IMG_0001.jpg');
    images.load('photo/scan-1.id-IMG_0001', 1600, 1055);
    // 3840 px in a stage of 1000: up to 1600 there is enough
    run('viewer.zoomIn');
    expect([viewer.percent(), images.sharp.includes('IMG_0001 0')]).toEqual([33, false]);
    run('viewer.toggleActual');
    expect(images.sharp).toContain('IMG_0001 0');
    const before = viewer.placement();
    images.load('id-IMG_0001.jpg.0?', 3840, 2533);
    expect(viewer.placement()).toEqual(before);
    expect(shown()).toHaveLength(2);
    // back at fit it stays, and nothing else is asked for
    run('viewer.fit');
    expect(images.sharp.filter((s) => s.startsWith('IMG_0001'))).toEqual([
      'IMG_0001 1600',
      'IMG_0001 0',
    ]);
  });

  describe('a RAW with a small picture inside', () => {
    const list = ['a.arw', 'b.arw', 'c.jpg'].map((name) => photo(name));
    const sensor = { width: 9504, height: 6336 };
    const developed = photoInfo({ ...sensor, preview: { width: 1616, height: 1080 } });

    async function open(px: number, info = developed) {
      const s = await setup(list, list[0].id, 'web', { width: px, height: px * 0.7 });
      s.api.photos.infos.set(list[0].id, info);
      return s;
    }

    it('is developed for the stage once somebody looks at it', async () => {
      const { images, viewer, run } = await open(2500);
      images.load('photo/scan-1.id-a.arw.2560?', 1616, 1080);
      await pass(DEVELOP_MS - 50);
      expect(images.sharp.filter((s) => s.startsWith('a'))).toEqual(['a 2560']);
      await pass(100);
      expect(images.sharp.filter((s) => s.startsWith('a'))).toEqual(['a 2560', 'a 2560s']);
      // the neighbours only as fast as they come
      expect(images.sharp).toContain('b 2560');
      expect(images.sharp).not.toContain('b 2560s');
      const before = viewer.placement();
      images.load('id-a.arw.2560s', 2560, 1707);
      expect(viewer.placement()).toEqual(before);
      run('viewer.toggleActual');
      expect(images.sharp).toContain('a 0');
    });

    it('is left alone while somebody pages', async () => {
      const { images, run } = await open(2500);
      images.load('photo/scan-1.id-a.arw.2560?', 1616, 1080);
      await pass(DEVELOP_MS - 50);
      run('viewer.next');
      await pass(DEVELOP_MS + HURRY_MS);
      expect(images.sharp).not.toContain('a 2560s');
    });

    it('is not developed where the picture inside is enough', async () => {
      const { images } = await open(1500);
      images.load('photo/scan-1.id-a.arw.1600?', 1616, 1080);
      await pass(2 * DEVELOP_MS);
      expect(images.sharp.filter((s) => s.startsWith('a'))).toEqual(['a 1600']);
    });

    it('or where the backend cannot do it', async () => {
      const { images } = await open(2500, photoInfo({ width: 1616, height: 1080 }));
      images.load('photo/scan-1.id-a.arw.2560?', 1616, 1080);
      await pass(2 * DEVELOP_MS);
      expect(images.sharp.filter((s) => s.startsWith('a'))).toEqual(['a 2560']);
    });

    it('on a very large screen the picture inside comes first, then every pixel', async () => {
      const { images } = await open(5000);
      images.load('photo/scan-1.id-a.arw.3840?', 1616, 1080);
      await pass(2 * DEVELOP_MS);
      expect(images.sharp.filter((s) => s.startsWith('a'))).toEqual(['a 3840', 'a 0']);
      expect(images.sharp).toContain('b 3840');
    });
  });

  it('without metadata the size comes from the photo itself', async () => {
    const list = photos(2);
    const images = new Images();
    const { photos: api } = fakes({
      providers: [{ provide: CREATE_IMAGE, useValue: images.create }],
    });
    api.infos.set(list[0].id, photoInfo({ width: null, height: null }));
    await openWith(api, list);
    const viewer = TestBed.inject(ViewerStore);
    viewer.show(list[0].id);
    TestBed.createComponent(Viewer);
    TestBed.tick();
    viewer.stage.set({ width: 1000, height: 800 });
    await pass(200);
    images.load('photo/scan-1.id-IMG_0001', 1600, 1200);
    expect(viewer.percent()).toBeNull();
    images.load('id-IMG_0001.jpg.0?', 4000, 3000);
    expect(viewer.percent()).toBe(25);
  });
});

describe('Viewer: failures', () => {
  it('says so in the place of the photo, asks again twice and then gives up', async () => {
    const { images, el, store, run, name, notices } = await setup();
    const lost = vi.spyOn(store, 'imagesLost');
    images.fail('thumb/scan-1.id-IMG_0001');
    expect(el.querySelector('.problem')).toBeNull();
    expect(el.querySelector('.waiting')).not.toBeNull();
    images.fail('photo/scan-1.id-IMG_0001');
    expect(el.querySelector('.problem')!.textContent).toContain('This photo cannot be shown.');
    expect(el.querySelector('.waiting')).toBeNull();
    await pass(400);
    expect(notices.spoken()).toContain('This photo cannot be shown.');
    await pass(2000);
    images.fail('IMG_0001.jpg.1600?v=1700000000000-1000&retry=1');
    await pass(4000);
    images.fail('IMG_0001.jpg.1600?v=1700000000000-1000&retry=2');
    const asked = images.made.length;
    await pass(60_000);
    expect(images.made).toHaveLength(asked);
    // the backend may have forgotten the scan (A14)
    expect(lost).toHaveBeenCalledTimes(1);
    run('viewer.next');
    expect(name()).toBe('IMG_0002.jpg');
    expect(el.querySelector('.problem')).toBeNull();
  });

  it('a photo that comes at the second try is simply there', async () => {
    const { images, el, shown } = await setup();
    images.fail('thumb/scan-1.id-IMG_0001');
    images.fail('photo/scan-1.id-IMG_0001');
    await pass(2000);
    images.load('retry=1', 1600, 1067);
    expect(el.querySelector('.problem')).toBeNull();
    expect(shown()).toHaveLength(1);
  });

  it('a deleted photo is called that', async () => {
    const { images, el, api } = await setup();
    api.photos.failInfo = { code: 'not_found', message: '' };
    images.fail('thumb/scan-1.id-IMG_0001');
    images.fail('photo/scan-1.id-IMG_0001');
    await pass(0);
    expect(el.querySelector('.problem')!.textContent).toContain('no longer there');
  });

  it('with a thumbnail there is something to look at: the message waits until it is certain', async () => {
    const { images, el } = await setup();
    images.load('thumb/scan-1.id-IMG_0001', 256, 171);
    images.fail('photo/scan-1.id-IMG_0001');
    expect(el.querySelector('.problem')).toBeNull();
    await pass(2000);
    images.fail('retry=1');
    await pass(4000);
    images.fail('retry=2');
    expect(el.querySelector('.problem')!.textContent).toContain('Only a smaller version');
  });
});

describe('Viewer: keys and pointers', () => {
  async function ready(list?: PhotoEntry[], start?: string) {
    const s = await setup(list, start);
    await pass(200);
    expect(s.viewer.percent()).toBe(26);
    return s;
  }

  it('arrows page at fit and move the photo when it is zoomed in', async () => {
    const { run, viewer, name } = await ready();
    expect(run('viewer.left')).toBe(false);
    run('viewer.right');
    expect(name()).toBe('IMG_0002.jpg');
    run('viewer.down');
    expect(name()).toBe('IMG_0003.jpg');
    run('viewer.up');
    run('viewer.left');
    expect(name()).toBe('IMG_0001.jpg');
    expect(run('viewer.panRight')).toBe(false);
    await pass(200);
    run('viewer.toggleActual');
    run('viewer.right');
    run('viewer.up');
    run('viewer.panRight');
    expect([name(), viewer.position()]).toEqual(['IMG_0001.jpg', { x: -200, y: 80 }]);
    // these still page
    run('viewer.next');
    expect([name(), viewer.zoomed()]).toEqual(['IMG_0002.jpg', false]);
    run('viewer.last');
    expect(name()).toBe('IMG_0006.jpg');
    expect(run('viewer.next')).toBe(false);
  });

  it('registers every action of the large view', async () => {
    const { actions } = await ready();
    const { ACTIONS } = await import('../../core/actions/action-catalog');
    const missing = ACTIONS.filter((a) => a.context === 'viewer' && !actions.available(a.id));
    expect(missing.map((a) => a.id)).toEqual([]);
  });

  it('a click zooms to 100 % at the pointer, a double click does it once', async () => {
    const { drag, viewer } = await ready();
    // jsdom: the stage lies at 0, 0 and has no size
    drag([[100, 50]]);
    expect([viewer.percent(), viewer.position().x]).toEqual([100, 100 - 100 * (3840 / 1000)]);
    drag([[100, 50]]);
    expect(viewer.percent()).toBe(100);
    await pass(DOUBLE_MS);
    drag([[100, 50]]);
    expect(viewer.zoomed()).toBe(false);
  });

  it('a drag is no click: it moves the zoomed photo', async () => {
    const { drag, viewer, name } = await ready();
    const path: [number, number][] = [
      [500, 400],
      [400, 380],
      [300, 350],
    ];
    drag(path);
    expect([viewer.zoomed(), name()]).toEqual([false, 'IMG_0001.jpg']);
    viewer.toggleActual();
    drag(path);
    expect([viewer.percent(), viewer.position()]).toEqual([100, { x: -200, y: -50 }]);
  });

  it('the wheel zooms at the pointer and does not scroll the page', async () => {
    const { stage, viewer } = await ready();
    const e = new WheelEvent('wheel', { deltaY: -200, clientX: 0, clientY: 0, cancelable: true });
    stage.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(viewer.percent()).toBe(39);
  });

  it('a finger swipes at fit, moves the photo when zoomed in, never pages by accident', async () => {
    const { drag, viewer, name } = await ready();
    drag(
      [
        [500, 400],
        [450, 400],
        [380, 405],
      ],
      TOUCH,
    );
    expect(name()).toBe('IMG_0002.jpg');
    drag(
      [
        [400, 400],
        [405, 500],
        [420, 650],
      ],
      TOUCH,
    );
    drag(
      [
        [5, 400],
        [100, 400],
        [200, 400],
      ],
      TOUCH,
    );
    expect(name()).toBe('IMG_0002.jpg');
    drag(
      [
        [400, 400],
        [500, 400],
      ],
      TOUCH,
    );
    expect(name()).toBe('IMG_0001.jpg');
    await pass(200);
    viewer.toggleActual();
    drag(
      [
        [500, 400],
        [400, 400],
      ],
      TOUCH,
    );
    expect([name(), viewer.position()]).toEqual(['IMG_0001.jpg', { x: -100, y: 0 }]);
  });

  it('two fingers do nothing yet', async () => {
    const { pointer, viewer, name } = await ready();
    pointer('pointerdown', 500, 400, TOUCH);
    pointer('pointerdown', 600, 400, { ...TOUCH, pointerId: 2, isPrimary: false });
    pointer('pointermove', 300, 400, TOUCH);
    pointer('pointerup', 300, 400, TOUCH);
    pointer('pointerup', 600, 400, { ...TOUCH, pointerId: 2, isPrimary: false });
    await pass(DOUBLE_MS);
    expect([name(), viewer.zoomed()]).toEqual(['IMG_0001.jpg', false]);
  });

  it('a tap shows and hides the toolbar, a double tap zooms', async () => {
    const { drag, viewer, el, layout } = await ready();
    await pass(IDLE_MS);
    expect(el.classList).toContain('idle');
    drag([[500, 400]], TOUCH);
    await pass(DOUBLE_MS);
    expect(el.classList).not.toContain('idle');
    drag([[500, 400]], TOUCH);
    await pass(DOUBLE_MS);
    expect(el.classList).toContain('idle');
    drag([[500, 400]], TOUCH);
    await pass(100);
    drag([[500, 400]], TOUCH);
    await pass(DOUBLE_MS);
    expect([viewer.percent(), el.classList.contains('idle')]).toEqual([100, true]);
    // the only way back for a finger
    layout.focusMode.set(true);
    TestBed.tick();
    expect(el.querySelector('.bar')).toBeNull();
    drag([[500, 400]], TOUCH);
    await pass(DOUBLE_MS);
    expect(el.querySelector('.bar')).not.toBeNull();
  });
});

describe('Viewer: context menu', () => {
  const right = (stage: Element, init: MouseEventInit = { button: 2 }) => {
    const e = new MouseEvent('contextmenu', { clientX: 70, clientY: 80, bubbles: true, ...init });
    stage.dispatchEvent(e);
  };

  it('has zoom, rotation, slide show and what else is to do with a photo', async () => {
    const { stage, viewer } = await setup();
    const menus = TestBed.inject(ContextMenuService);
    right(stage);
    expect(menus.open()).toMatchObject({
      label: 'IMG_0001.jpg',
      anchor: { x: 70, top: 80, bottom: 80 },
      keyboard: false,
      before: stage,
    });
    expect(
      menus
        .open()!
        .items()
        .map((i) => i?.key ?? '-'),
    ).toEqual([
      'viewer.toggleActual',
      'viewer.zoomIn',
      'viewer.zoomOut',
      '-',
      'viewer.rotateLeft',
      'viewer.rotateRight',
      '-',
      'viewer.slideshow',
      'view.inspector',
      '-',
      'photo.export',
      'photo.download',
      'photo.copyPath',
      '-',
      'viewer.close',
    ]);
    menus.close();
    expect(viewer.open()).toBe(true);
  });

  it('opens in the middle of the photo by key', async () => {
    const { stage, run } = await setup();
    const menus = TestBed.inject(ContextMenuService);
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 1000, 600));
    run('viewer.menu');
    const wanted = { anchor: { x: 500, top: 400, bottom: 400 }, keyboard: true };
    expect(menus.open()).toMatchObject(wanted);
    menus.close();
    right(stage, { button: 0 });
    expect(menus.open()).toMatchObject(wanted);
  });

  it('the finger that opened it is no tap', async () => {
    const { el, stage, pointer } = await setup();
    const idle = () => el.classList.contains('idle');
    pointer('pointerdown', 100, 100, { pointerType: 'touch' });
    right(stage);
    pointer('pointerup', 100, 100, { pointerType: 'touch' });
    await pass(DOUBLE_MS + 1);
    expect(idle()).toBe(false);
  });

  it('the slide show waits: the menu is about the photo it was opened for', async () => {
    const { images, run, store, stage } = await setup();
    const menus = TestBed.inject(ContextMenuService);
    images.load('photo/scan-1.id-IMG_0001', 1600, 1200);
    run('viewer.slideshow');
    TestBed.tick();
    right(stage);
    TestBed.tick();
    await pass(60_000);
    expect(store.photoIndex()).toBe(0);
    menus.close();
    TestBed.tick();
    await pass(60_000);
    expect(store.photoIndex()).toBe(1);
  });
});

describe('Viewer: slide show', () => {
  it('counts from the moment the photo is there and stops at the last one', async () => {
    const { images, run, name, viewer, settings, notices } = await setup(photos(3));
    settings.set('viewer.interval', '3');
    run('viewer.slideshow');
    expect([viewer.playing(), notices.spoken()]).toEqual([
      true,
      'Slide show started, 3 seconds per photo.',
    ]);
    await pass(10_000);
    expect(name()).toBe('IMG_0001.jpg');
    images.load('photo/scan-1.id-IMG_0001', 1600, 1067);
    await pass(2900);
    expect(name()).toBe('IMG_0001.jpg');
    await pass(100);
    expect(name()).toBe('IMG_0002.jpg');
    // one that cannot be shown does not stop it
    images.fail('photo/scan-1.id-IMG_0002');
    images.load('photo/scan-1.id-IMG_0003', 1600, 1067);
    await pass(3000);
    expect(name()).toBe('IMG_0003.jpg');
    await pass(3000);
    expect([name(), viewer.playing()]).toEqual(['IMG_0003.jpg', false]);
    expect(notices.notice()?.text).toContain('last photo');
    // once more: from the start
    run('viewer.slideshow');
    expect([name(), viewer.playing()]).toEqual(['IMG_0001.jpg', true]);
  });

  it('goes on after paging by hand, with the whole time', async () => {
    const { images, run, name, viewer } = await setup();
    images.load('photo/scan-1.id-IMG_0001', 1600, 1067);
    images.load('photo/scan-1.id-IMG_0002', 1600, 1067);
    run('viewer.space');
    await pass(4000);
    run('viewer.next');
    await pass(4000);
    expect([name(), viewer.playing()]).toEqual(['IMG_0002.jpg', true]);
    await pass(1000);
    expect(name()).toBe('IMG_0003.jpg');
  });

  it('waits while somebody looks closer or a dialog is open; closing ends it', async () => {
    const { images, run, name, viewer, fixture } = await setup();
    const dialogs = TestBed.inject(DialogService);
    images.load('photo/scan-1.id-IMG_0001', 1600, 1067);
    run('viewer.slideshow');
    run('viewer.toggleActual');
    await pass(20_000);
    run('viewer.fit');
    dialogs.show('settings');
    TestBed.tick();
    await pass(20_000);
    expect(name()).toBe('IMG_0001.jpg');
    dialogs.close({ restoreFocus: false });
    fixture.destroy();
    expect(viewer.playing()).toBe(false);
  });

  it('the space bar shows the next photo when that is the setting (E7)', async () => {
    const { run, name, viewer, settings } = await setup();
    settings.set('viewer.space', 'next');
    run('viewer.space');
    expect([name(), viewer.playing()]).toEqual(['IMG_0002.jpg', false]);
  });
});

describe('Viewer: toolbar, filmstrip, focus', () => {
  it('names the photo, its place and the zoom; every button has a name', async () => {
    const { el, stage, notices, run } = await setup();
    await pass(200);
    expect(el.getAttribute('aria-label')).toBe('Large view: IMG_0001.jpg');
    expect(document.activeElement).toBe(stage);
    expect(el.querySelector('.count')!.textContent).toBe('[1/6]');
    expect(el.querySelector('.percent')!.textContent).toBe('26 %');
    const buttons = [...el.querySelectorAll('button')];
    expect(buttons.length).toBeGreaterThan(12);
    expect(buttons.filter((b) => !b.getAttribute('aria-label'))).toEqual([]);
    run('viewer.next');
    run('viewer.next');
    await pass(400);
    expect(notices.spoken()).toBe('IMG_0003.jpg, 3 of 6');
  });

  it('shows a prominent labeled Edit button beside Close that toggles the editor state', async () => {
    const { el } = await setup();
    const editBtn = el.querySelector<HTMLButtonElement>('.bar-end .edit-btn');
    const closeBtn = el.querySelector<HTMLButtonElement>('.bar-end .close-btn');
    expect(editBtn).not.toBeNull();
    expect(closeBtn).not.toBeNull();
    expect(editBtn!.nextElementSibling).toBe(closeBtn);
    expect(editBtn!.textContent?.trim()).toBe('Edit');
    expect(editBtn!.getAttribute('aria-label')).toContain('Edit');
    expect(editBtn!.getAttribute('aria-pressed')).toBe('false');

    editBtn!.click();
    TestBed.tick();
    expect(editBtn!.getAttribute('aria-pressed')).toBe('true');

    editBtn!.click();
    await pass(0);
    expect(editBtn!.getAttribute('aria-pressed')).toBe('false');
  });

  it('shows interactive tagging controls in the toolbar when writable and read-only badges otherwise', async () => {
    const { api, el, store } = await setup(photos(3), undefined, 'desktop');
    const library = TestBed.inject(LibraryStore);
    const id = 'id-IMG_0001.jpg';
    const initial = itemState(id, { rating: 2, color: 'blue', rejected: true });
    api.sidecar.states.set(id, initial);
    api.photos.last.emit({ kind: 'states', items: [initial] });
    TestBed.tick();
    // Read-only before capabilities are writable
    expect(el.querySelectorAll('.tags button')).toHaveLength(0);
    expect(el.querySelector('.tags .ro-stars')?.textContent).toContain('★★');
    expect(el.querySelector('.tags .ro-rejected')).not.toBeNull();

    // Writable: every button has an aria-label and updates tags
    library.state.set(api.library.state);
    TestBed.tick();
    const tagButtons = [...el.querySelectorAll<HTMLButtonElement>('.tags button')];
    expect(tagButtons).toHaveLength(10); // 5 stars + 4 colours + 1 reject
    expect(tagButtons.filter((b) => !b.getAttribute('aria-label'))).toEqual([]);
    // Clicking active star (2) clears to 0; clicking star 4 sets to 4
    el.querySelectorAll<HTMLButtonElement>('.tags .star')[1].click();
    await pass(0);
    expect(store.tagsOf(id).rating).toBe(0);
    el.querySelectorAll<HTMLButtonElement>('.tags .star')[3].click();
    await pass(0);
    expect(store.tagsOf(id).rating).toBe(4);
    el.querySelector<HTMLButtonElement>('.tags .reject-btn')!.click();
    await pass(0);
    expect(store.tagsOf(id).rejected).toBe(false);
  });

  it('offers what the host can do: a download, or the file manager', async () => {
    const labels = (el: HTMLElement) =>
      [...el.querySelectorAll('button')].map((b) =>
        b.getAttribute('aria-label')?.replace(/ \(.*\)$/, ''),
      );
    const web = labels((await setup()).el);
    expect(web).toContain('Download original');
    expect(web).not.toContain('Open with default app');
    TestBed.resetTestingModule();
    const desktop = labels((await setup(photos(2), undefined, 'desktop')).el);
    expect(desktop).toContain('Open with default app');
    expect(desktop).not.toContain('Download original');
  });

  it('a file name is text, whatever it says', async () => {
    const evil = photo('<img src=x onerror=alert(1)>.jpg');
    const { el } = await setup([evil]);
    expect(el.querySelector('.name')!.textContent).toBe(evil.name);
    expect(el.querySelector('.name img')).toBeNull();
  });

  it('goes after a rest, not while it is pointed at or has the focus', async () => {
    const { el, stage } = await setup();
    const bar = el.querySelector('.bar') as HTMLElement;
    const idle = () => el.classList.contains('idle');
    await pass(IDLE_MS);
    expect(idle()).toBe(true);
    const move = (x: number) =>
      stage.dispatchEvent(new PointerEvent('pointermove', { clientX: x, bubbles: true }));
    move(10);
    TestBed.tick();
    expect(idle()).toBe(false);
    await pass(IDLE_MS);
    // the pointer rests, only the photo below it changed
    move(10);
    TestBed.tick();
    expect(idle()).toBe(true);
    bar.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
    await pass(2 * IDLE_MS);
    expect(idle()).toBe(false);
    bar.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
    await pass(IDLE_MS);
    expect(idle()).toBe(true);
    bar.querySelector('button:not([disabled])')!.dispatchEvent(new FocusEvent('focusin'));
    (bar.querySelector('button:not([disabled])') as HTMLElement).focus();
    await pass(2 * IDLE_MS);
    expect(idle()).toBe(false);
    stage.focus();
    await pass(IDLE_MS);
    expect(idle()).toBe(true);
  });

  it('pinning and the filmstrip are settings; asking for one ends the focus mode', async () => {
    const { el, run, settings, layout, actions } = await setup();
    run('viewer.toolbar');
    expect([settings.get('viewer.pinToolbar'), el.classList.contains('pinned')]).toEqual([
      true,
      true,
    ]);
    run('viewer.filmstrip');
    expect(el.querySelector('app-filmstrip')).not.toBeNull();
    layout.toggleFocusMode();
    TestBed.tick();
    expect(el.querySelector('.bar, app-filmstrip')).toBeNull();
    expect(actions.checked('viewer.filmstrip')).toBe(false);
    run('viewer.filmstrip');
    expect(layout.focusMode()).toBe(false);
    expect(el.querySelector('app-filmstrip')).not.toBeNull();
  });

  it('the filmstrip shows the format while a thumbnail fails, never a broken image', async () => {
    const { el, run } = await setup(photos(3));
    run('viewer.filmstrip');
    const cell = el.querySelector('app-filmstrip button')!;
    const img = cell.querySelector('img')!;
    expect(cell.textContent!.trim()).toBe('JPG');
    img.dispatchEvent(new Event('error'));
    expect(img.hidden).toBe(true);
    img.dispatchEvent(new Event('load'));
    expect(img.hidden).toBe(false);
  });

  it('the filmstrip draws a few of many photos, marks the current one and jumps', async () => {
    const { el, run, name } = await setup(photos(3000), 'id-IMG_1500.jpg');
    run('viewer.filmstrip');
    const cells = () => [...el.querySelectorAll<HTMLButtonElement>('app-filmstrip button')];
    expect(cells().length).toBeLessThan(10);
    expect(el.querySelector('app-filmstrip')!.getAttribute('tabindex')).toBe('0');
    expect(cells().every((c) => c.tabIndex === -1)).toBe(true);
    const current = () =>
      cells()
        .filter((c) => c.getAttribute('aria-current') === 'true')
        .map((c) => c.getAttribute('aria-label'));
    expect(current()).toEqual(['IMG_1500.jpg']);
    cells()
      .find((c) => c.title === 'IMG_1502.jpg')!
      .click();
    TestBed.tick();
    expect([name(), current()]).toEqual(['IMG_1502.jpg', ['IMG_1502.jpg']]);
  });

  it('the focus does not get lost with the panel it was in', async () => {
    const { el, stage, layout } = await setup();
    (el.querySelector('.bar button:not([disabled])') as HTMLElement).focus();
    layout.toggleFocusMode();
    TestBed.tick();
    expect(document.activeElement).toBe(stage);
  });

  it('time between two presses decides, not the number of photos', async () => {
    const { images, run } = await setup(photos(40));
    await pass(HURRY_MS);
    run('viewer.last');
    expect(images.sharp).toContain('IMG_0040 1600');
  });

  it('refreshes viewer and filmstrip URLs when editHash changes, but ignores star ratings', async () => {
    const { images, el, run, store } = await setup(photos(3));
    run('viewer.filmstrip');
    const id = 'id-IMG_0001.jpg';
    const filmstripImg = () => el.querySelector<HTMLImageElement>('app-filmstrip button img')!;
    expect(filmstripImg().getAttribute('src')).toBe(
      'thumb/scan-1.id-IMG_0001.jpg.256?v=1700000000000-1000',
    );
    const beforeCount = images.made.length;

    // Rating does not reload viewer images or change filmstrip URL
    await store.setRating([id], 5);
    TestBed.tick();
    expect(images.made.length).toBe(beforeCount);
    expect(filmstripImg().getAttribute('src')).toBe(
      'thumb/scan-1.id-IMG_0001.jpg.256?v=1700000000000-1000',
    );

    // Pushing a new editHash immediately loads updated thumb & sharp image and refreshes filmstrip
    store.applyEditState(id, 'aabbccddeeff', 2);
    TestBed.tick();
    expect(images.addresses).toContain(
      'thumb/scan-1.id-IMG_0001.jpg.256?v=1700000000000-1000-aabbccddeeff',
    );
    expect(images.addresses).toContain(
      'photo/scan-1.id-IMG_0001.jpg.1600?v=1700000000000-1000-aabbccddeeff',
    );
    expect(filmstripImg().getAttribute('src')).toBe(
      'thumb/scan-1.id-IMG_0001.jpg.256?v=1700000000000-1000-aabbccddeeff',
    );
  });

  it('peeks original while Option/Alt is held in editor mode and respects tool & combo guards', async () => {
    const list = photos(6);
    const { api } = await setup(list, list[0].id, 'desktop');
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const editor = TestBed.inject(EditorStore);
    editor.openEditor('edit');
    await pass(0);

    // Hold Alt -> original; release Alt -> edited
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }),
    );
    TestBed.tick();
    expect(editor.effectiveCompareMode()).toBe('original');

    document.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Alt', altKey: false, bubbles: true }),
    );
    TestBed.tick();
    expect(editor.effectiveCompareMode()).toBe('off');

    // Pressing another key while holding Alt cancels peek immediately (e.g. Option+7 `|`)
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }),
    );
    expect(editor.peekOriginal()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '|', altKey: true, bubbles: true }));
    expect(editor.peekOriginal()).toBe(false);

    // Window blur releases peek so it never gets stuck on Alt+Tab
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }),
    );
    expect(editor.peekOriginal()).toBe(true);
    window.dispatchEvent(new Event('blur'));
    expect(editor.peekOriginal()).toBe(false);

    // Does not interfere with spot heal or mask brush Alt modifiers
    editor.toggleSpotHeal();
    expect(editor.spotHealMode()).toBe(true);
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }),
    );
    expect(editor.peekOriginal()).toBe(false);
    editor.exitSpotHeal();

    // Does not hijack Alt while typing in a text input
    const input = document.createElement('input');
    input.type = 'text';
    document.body.append(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', altKey: true, bubbles: true }));
    expect(editor.peekOriginal()).toBe(false);
    input.remove();
  });

  it('cycles sharpest eyes with viewer.zoomNextEye (Shift+z) and follows faces on paging with viewer.toggleFaceFollow (Shift+f)', async () => {
    const list = photos(3);
    const { api, viewer, run } = await setup(list, list[0].id);
    viewer.stage.set({ width: 1000, height: 800 });
    viewer.picture.set({ size: { width: 4000, height: 2000 }, exact: true });

    api.sidecar.qualityByPhoto.set(list[0].id, {
      photoId: list[0].id,
      faceCount: 2,
      anyClosed: false,
      anySquinting: false,
      bestSharpness: 92,
      primaryEye: [0.25, 0.3],
      faces: [
        {
          faceIndex: 0,
          bounds: { x: 0.6, y: 0.2, width: 0.2, height: 0.3 },
          leftEye: [0.68, 0.35],
          rightEye: [0.74, 0.35],
          bestEye: [0.68, 0.35],
          ear: 0.28,
          blink: 'open',
          sharpness: 75,
        },
        {
          faceIndex: 1,
          bounds: { x: 0.15, y: 0.2, width: 0.2, height: 0.3 },
          leftEye: [0.25, 0.3],
          rightEye: [0.31, 0.3],
          bestEye: [0.25, 0.3],
          ear: 0.31,
          blink: 'open',
          sharpness: 92,
        },
      ],
    });
    api.sidecar.qualityByPhoto.set(list[1].id, {
      photoId: list[1].id,
      faceCount: 1,
      anyClosed: false,
      anySquinting: false,
      bestSharpness: 86,
      primaryEye: [0.72, 0.42],
      faces: [
        {
          faceIndex: 0,
          bounds: { x: 0.6, y: 0.25, width: 0.24, height: 0.35 },
          leftEye: [0.72, 0.42],
          rightEye: [0.78, 0.42],
          bestEye: [0.72, 0.42],
          ear: 0.3,
          blink: 'open',
          sharpness: 86,
        },
      ],
    });

    // 1st press: sharpest face ([0.25, 0.3]) at 100 %
    run('viewer.zoomNextEye');
    await pass(0);
    expect(viewer.actual()).toBe(true);
    const posSharpest = viewer.position();
    expect(posSharpest.x).toBeGreaterThan(0);

    // 2nd press: second face ([0.68, 0.35]) at 100 %
    run('viewer.zoomNextEye');
    await pass(0);
    expect(viewer.actual()).toBe(true);
    const posSecond = viewer.position();
    expect(posSecond.x).toBeLessThan(0);

    // 3rd press: back to Fit
    run('viewer.zoomNextEye');
    await pass(0);
    expect(viewer.zoomed()).toBe(false);

    // Enable face follow (Shift+f), zoom in, then step to next photo -> centers on next photo's primaryEye!
    run('viewer.toggleFaceFollow');
    expect(viewer.faceFollow()).toBe(true);
    run('viewer.zoomNextEye');
    await pass(0);
    expect(viewer.actual()).toBe(true);

    run('viewer.next');
    viewer.picture.set({ size: { width: 4000, height: 2000 }, exact: true });
    await pass(0);
    expect(viewer.photo()?.id).toBe(list[1].id);
    expect(viewer.actual()).toBe(true);
    expect(viewer.position().x).toBeLessThan(0);
  });
});
