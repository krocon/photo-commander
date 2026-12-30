import { ComponentFixture, TestBed } from '@angular/core/testing';
import { photos } from '../testing/fixtures';
import { fakes, tick } from '../testing/setup';
import { App } from './app';
import { BackendStatus } from './core/backend/backend-status';
import { LayoutStore } from './features/shell/layout.store';
import { PhotosStore } from './features/photos/photos.store';
import { ViewerStore } from './features/viewer/viewer.store';
import { DialogService } from './shared/dialog/dialog.service';

describe('App', () => {
  let api: ReturnType<typeof fakes>;
  let fixture: ComponentFixture<App>;
  let store: PhotosStore;

  beforeEach(async () => {
    api = fakes({ host: 'desktop', os: 'mac' });
    vi.spyOn(TestBed.inject(BackendStatus), 'start').mockImplementation(() => undefined);
    fixture = TestBed.createComponent(App);
    document.body.append(fixture.nativeElement);
    store = TestBed.inject(PhotosStore);
    await fixture.whenStable();
    await tick(10);
    api.photos.last.finish(photos(12));
    await settle();
  });
  afterEach(() => fixture.nativeElement.remove());

  const settle = async () => {
    await fixture.whenStable();
    await tick(10);
    await fixture.whenStable();
  };
  const el = <T extends Element = HTMLElement>(css: string) =>
    (fixture.nativeElement as HTMLElement).querySelector<T>(css);
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
    await settle();
  };

  it('starts with the grid of the first folder, one region each', () => {
    expect(el('app-photo-grid')).not.toBeNull();
    expect(el('app-toolbar')).not.toBeNull();
    expect(el('app-viewer')).toBeNull();
    expect(store.photoIndex()).toBe(-1);
    expect(store.total()).toBe(12);
  });

  it('covers the grid with the large view and takes it out of reach', async () => {
    await press('d');
    expect(TestBed.inject(ViewerStore).open()).toBe(true);
    expect(el('app-photo-grid')!.inert).toBe(true);
    expect(el('app-toolbar')!.inert).toBe(true);
    // actions of the grid are out of reach as well
    await press('b');
    expect(TestBed.inject(LayoutStore).sidebar()).toBe(true);
    await press('g');
    expect(el('app-viewer')).toBeNull();
    expect(el('app-photo-grid')!.inert).toBe(false);
  });

  it('a digit starts the search, other keys stay shortcuts (E2)', async () => {
    const before = TestBed.inject(LayoutStore).searchRequests();
    await press('4');
    expect(store.query()).toBe('4');
    expect(TestBed.inject(LayoutStore).searchRequests()).toBe(before + 1);
  });

  it('a dialog owns the keyboard', async () => {
    TestBed.inject(DialogService).show('about');
    await settle();
    await press('d');
    expect(TestBed.inject(ViewerStore).open()).toBe(false);
  });

  it('H leaves nothing but the photos', async () => {
    await press('h');
    for (const part of ['app-toolbar', 'app-sidebar', 'app-status-bar']) {
      expect(el(part), part).toBeNull();
    }
    await press('Escape');
    expect(el('app-toolbar')).not.toBeNull();
  });
});
