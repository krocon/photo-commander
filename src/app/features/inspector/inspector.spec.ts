import { TestBed } from '@angular/core/testing';
import { fakes, openWith, tick } from '../../../testing/setup';
import { itemState, photo, photoInfo, photos, variantPhoto } from '../../../testing/fixtures';
import { DialogService } from '../../shared/dialog/dialog.service';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewActions } from '../shell/view-actions';
import { Inspector } from './inspector';
import { INFO_DELAY_MS } from './photo-info.store';

const [A, B] = photos(2).map((p) => p.id);

async function setup(options: Parameters<typeof fakes>[0] = {}) {
  const api = fakes(options);
  api.library.tree = { '/photos': [{ path: '/photos/2025', name: '2025', photos: null }] };
  api.photos.infos.set(A, photoInfo({ location: '/photos/A', lens: 'Lens A', iso: 100 }));
  api.photos.infos.set(B, photoInfo({ location: '/photos/B', lens: 'Lens B', iso: 200 }));
  TestBed.inject(ViewActions).register();
  const store = TestBed.inject(PhotosStore);
  await openWith(api.photos, photos(2));
  store.setCursor(A);
  const fixture = TestBed.createComponent(Inspector);
  const el = fixture.nativeElement as HTMLElement;
  const settle = async (ms = INFO_DELAY_MS + 30) => {
    await fixture.whenStable();
    await tick(ms);
    await fixture.whenStable();
  };
  await settle();
  const row = (label: string) =>
    [...el.querySelectorAll('dt')].find((dt) => dt.textContent === label)?.nextElementSibling
      ?.textContent;
  return { api, store, fixture, el, settle, row };
}

describe('Inspector', () => {
  it('shows exposure and rows of the photo with the cursor', async () => {
    const { el, row } = await setup();
    expect(el.getAttribute('role')).toBe('complementary');
    expect(el.querySelector('.exposure')?.textContent).toBe('ISO 100');
    expect([row('File name'), row('Location'), row('Lens')]).toEqual([
      'IMG_0001.jpg',
      '/photos/A',
      'Lens A',
    ]);
    expect(row('Flash')).toBeUndefined();
  });

  it('keeps the rows until the next photo is read: nothing jumps', async () => {
    const { store, el, fixture, settle, row } = await setup();
    const labels = () => [...el.querySelectorAll('dt')].map((dt) => dt.textContent);
    const before = labels();
    store.setCursor(B);
    await fixture.whenStable();
    expect(labels()).toEqual(before);
    // the name is known at once, the rest is marked as not there yet
    expect(row('File name')).toBe('IMG_0002.jpg');
    expect(el.querySelector('.info')?.getAttribute('aria-busy')).toBe('true');
    await settle();
    expect(row('Lens')).toBe('Lens B');
    expect(el.querySelector('.info')?.getAttribute('aria-busy')).toBe('false');
  });

  it('says why a photo cannot be read and shows nothing of the one before', async () => {
    const { api, store, el, settle, row } = await setup();
    api.photos.failInfo = { code: 'not_found', message: 'secret' };
    store.setCursor(B);
    await settle();
    expect(el.querySelector('.error')?.textContent).toContain('Not found.');
    expect(row('Lens')).toBeUndefined();
    expect(row('File name')).toBe('IMG_0002.jpg');
    expect(el.querySelector('.exposure')?.textContent).toBe('');
  });

  it('gives a hint on a folder tile', async () => {
    const { store, el, settle } = await setup();
    store.setCursor('/photos/2025');
    await settle();
    expect(el.querySelector('dl')).toBeNull();
    expect(el.textContent).toContain('Go to a photo');
  });

  it('offers what this host can do', async () => {
    const labels = (el: HTMLElement) =>
      [...el.querySelectorAll('.actions button')].map((b) => b.textContent?.trim());
    const web = await setup();
    expect(labels(web.el)).toEqual(['Download original', 'Copy path']);
    TestBed.resetTestingModule();
    const desktop = await setup({ host: 'desktop' });
    expect(labels(desktop.el)).toHaveLength(3);
    desktop.el.querySelectorAll<HTMLElement>('.actions button')[1].click();
    expect(desktop.api.photos.calls).toContain(`openExternal scan-1 ${A}`);
  });

  it('closes and gives the keys back to the grid', async () => {
    const { el } = await setup();
    const layout = TestBed.inject(LayoutStore);
    layout.toggle('inspector');
    el.querySelector<HTMLElement>('header button')!.click();
    expect(layout.inspector()).toBe(false);
    expect(layout.gridRequests()).toBe(1);
  });

  it('edits tags interactively when writable and shows read-only display otherwise', async () => {
    const { api, store, el, fixture } = await setup({ host: 'desktop' });
    const library = TestBed.inject(LibraryStore);
    const initial = itemState(A, { rating: 3, color: 'green', rejected: true });
    api.sidecar.states.set(A, initial);
    // Read-only before capabilities are writable
    api.photos.last.emit({ kind: 'states', items: [initial] });
    await fixture.whenStable();
    expect(el.querySelectorAll('.tagging button')).toHaveLength(0);
    expect(el.querySelector('.tagging')?.textContent).toContain('★★★');
    expect(el.querySelector('.tagging')?.textContent).toContain('Green');
    expect(el.querySelector('.tagging')?.textContent).toContain('Rejected');

    // Writable: interactive buttons (and outside .actions)
    library.state.set(api.library.state);
    await fixture.whenStable();
    const stars = [...el.querySelectorAll<HTMLButtonElement>('.tagging .star')];
    expect(stars).toHaveLength(5);
    expect(stars[2].getAttribute('aria-pressed')).toBe('true');
    // Clicking active star clears rating to 0
    stars[2].click();
    await fixture.whenStable();
    expect(store.tagsOf(A).rating).toBe(0);
    stars[4].click();
    await fixture.whenStable();
    expect(store.tagsOf(A).rating).toBe(5);
    // Toggle colour and rejected
    el.querySelector<HTMLButtonElement>('.tagging .color-btn')!.click();
    await fixture.whenStable();
    expect(store.tagsOf(A).color).toBe('red');
    el.querySelector<HTMLButtonElement>('.tagging .reject-btn')!.click();
    await fixture.whenStable();
    expect(store.tagsOf(A).rejected).toBe(false);
  });

  it('shows a variant banner with base photo info and rename button outside .actions', async () => {
    const { api, store, el, fixture } = await setup({ host: 'desktop' });
    const library = TestBed.inject(LibraryStore);
    const base = photo('DSC01510.ARW');
    const v01 = variantPhoto(base, '01', { variantLabel: 'S/W 16:9' });
    await openWith(api.photos, [base, v01]);

    // Base photo has no variant banner
    store.setCursor(base.id);
    await fixture.whenStable();
    expect(el.querySelector('.variant-banner')).toBeNull();

    // Variant shows banner (without rename button in read-only mode)
    store.setCursor(v01.id);
    await fixture.whenStable();
    expect(el.querySelector('.variant-banner')?.textContent).toContain('Variant 01');
    expect(el.querySelector('.variant-banner')?.textContent).toContain('S/W 16:9');
    expect(el.querySelector('.variant-banner')?.textContent).toContain('Base: DSC01510.ARW');
    expect(el.querySelector('.variant-rename')).toBeNull();

    // Writable mode adds Rename button outside .actions and opens renameVariant dialog
    library.state.set(api.library.state);
    await fixture.whenStable();
    expect(el.querySelectorAll('.actions button')).toHaveLength(3);
    const renameBtn = el.querySelector<HTMLButtonElement>('.variant-rename')!;
    expect(renameBtn).not.toBeNull();
    renameBtn.click();
    expect(TestBed.inject(DialogService).open()).toBe('renameVariant');
  });

  it('supports resizing via the left splitter and collapsing the histogram', async () => {
    const { el, fixture } = await setup();
    const layout = TestBed.inject(LayoutStore);
    const splitter = el.querySelector<HTMLElement>('.splitter')!;
    expect(splitter).not.toBeNull();
    expect(layout.inspectorWidth()).toBe(320);

    // ArrowLeft on the left-edge splitter widens the right panel; ArrowRight narrows it
    splitter.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }),
    );
    await fixture.whenStable();
    expect(layout.inspectorWidth()).toBe(370);
    expect(el.style.width).toBe('370px');

    splitter.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await fixture.whenStable();
    expect(layout.inspectorWidth()).toBe(320);

    // Collapsing the histogram hides <app-histogram> and persists the toggle
    const histToggle = el.querySelector<HTMLButtonElement>('.histogram-toggle')!;
    expect(el.querySelector('app-histogram')).not.toBeNull();
    histToggle.click();
    await fixture.whenStable();
    expect(layout.inspectorHistogram()).toBe(false);
    expect(el.querySelector('app-histogram')).toBeNull();
    histToggle.click();
    await fixture.whenStable();
    expect(layout.inspectorHistogram()).toBe(true);
    expect(el.querySelector('app-histogram')).not.toBeNull();
  });
});

describe('Histogram', () => {
  /** jsdom loads no pictures: the test decides what became of them. */
  class FakeImage {
    static made: FakeImage[] = [];
    crossOrigin: string | null = null;
    src = '';
    naturalWidth = 1;
    naturalHeight = 1;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      FakeImage.made.push(this);
    }
  }

  beforeEach(() => {
    FakeImage.made = [];
    vi.stubGlobal('Image', FakeImage);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('asks for the small thumbnail in a way that lets it read the pixels', async () => {
    const { store, settle } = await setup();
    const image = FakeImage.made.at(-1)!;
    expect(image.src).toContain(`thumb/scan-1.${A}.256`);
    expect(image.crossOrigin).toBe('anonymous');
    // going on: an answer for the photo before means nothing any more
    store.setCursor(B);
    await settle();
    expect(image.onload).toBeNull();
    expect(FakeImage.made.at(-1)!.src).toContain(B);
  });

  it('a picture that cannot be shown or read leaves a quiet note', async () => {
    const { el, fixture } = await setup();
    FakeImage.made.at(-1)!.onerror!();
    await fixture.whenStable();
    expect(el.querySelector('app-histogram')?.textContent).toContain('No histogram');
  });

  it('a locked canvas is no error', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: () => undefined,
      getImageData: () => {
        throw new DOMException('tainted', 'SecurityError');
      },
    } as unknown as CanvasRenderingContext2D);
    const { el, fixture } = await setup();
    FakeImage.made.at(-1)!.onload!();
    await fixture.whenStable();
    expect(el.querySelector('app-histogram')?.textContent).toContain('No histogram');
  });

  it('reloads the histogram thumbnail when editHash changes, not on star ratings', async () => {
    const { store, settle } = await setup();
    const initialCount = FakeImage.made.length;
    expect(FakeImage.made.at(-1)!.src).toBe(`thumb/scan-1.${A}.256?v=1700000000000-1000`);

    await store.setRating([A], 4);
    await settle();
    expect(FakeImage.made.length).toBe(initialCount);

    store.applyEditState(A, '112233445566', 1);
    await settle();
    expect(FakeImage.made.length).toBe(initialCount + 1);
    expect(FakeImage.made.at(-1)!.src).toBe(
      `thumb/scan-1.${A}.256?v=1700000000000-1000-112233445566`,
    );
  });
});
