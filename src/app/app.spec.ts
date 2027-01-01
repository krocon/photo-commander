import { ComponentFixture, TestBed } from '@angular/core/testing';
import { photos } from '../testing/fixtures';
import { fakes, tick } from '../testing/setup';
import { App } from './app';
import { ActionService } from './core/actions/action.service';
import { BackendStatus } from './core/backend/backend-status';
import { EditorStore } from './features/editor/editor.store';
import { LayoutStore } from './features/shell/layout.store';
import { PhotosStore } from './features/photos/photos.store';
import { SelectionStore } from './features/photos/selection.store';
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

  it('tags photos with Lightroom shortcuts in grid and viewer, and / focuses search (E21, E22)', async () => {
    const before = TestBed.inject(LayoutStore).searchRequests();
    store.setCursor('id-IMG_0001.jpg');
    await settle();
    await press('4');
    expect(store.query()).toBe('');
    expect(store.tagsOf('id-IMG_0001.jpg').rating).toBe(4);
    await press('6');
    expect(store.tagsOf('id-IMG_0001.jpg').color).toBe('red');
    await press('x');
    expect(store.tagsOf('id-IMG_0001.jpg').rejected).toBe(true);
    // Shift+5 rates and advances to the next photo across keyboard layouts
    await press('%', { shiftKey: true, code: 'Digit5' });
    expect(store.tagsOf('id-IMG_0001.jpg').rating).toBe(5);
    expect(store.currentPhoto()?.id).toBe('id-IMG_0002.jpg');
    // Tagging also works in the large view
    await press('d');
    expect(TestBed.inject(ViewerStore).open()).toBe(true);
    await press('3');
    expect(store.tagsOf('id-IMG_0002.jpg').rating).toBe(3);
    await press('g');
    await press('/');
    expect(TestBed.inject(LayoutStore).searchRequests()).toBe(before + 1);
  });

  it('a dialog owns the keyboard', async () => {
    TestBed.inject(DialogService).show('about');
    await settle();
    await press('d');
    expect(TestBed.inject(ViewerStore).open()).toBe(false);
  });

  it('an import of settings is on the screen at once', async () => {
    TestBed.inject(ActionService).run('app.importSettings');
    await settle();
    const input = el<HTMLInputElement>('app-import-dialog input[type=file]')!;
    const settings = {
      'appearance.theme': 'light',
      'layout.sidebar': false,
      'general.language': 'de',
    };
    const text = JSON.stringify({ format: 'photo-commander-settings', version: 1, settings });
    Object.defineProperty(input, 'files', { value: [new File([text], 'x.json')] });
    input.dispatchEvent(new Event('change'));
    await settle();
    expect(document.documentElement.dataset['theme']).toBe('dark');
    el('app-import-dialog .btn.primary')!.click();
    await settle();
    expect(el('app-import-dialog')).toBeNull();
    expect(document.documentElement.dataset['theme']).toBe('light');
    expect(el('app-sidebar')).toBeNull();
    expect(el('app-notices')!.textContent).toContain('Importiert: 3 Einstellungen.');
  });

  it('H leaves nothing but the photos', async () => {
    await press('h');
    for (const part of ['app-toolbar', 'app-sidebar', 'app-status-bar']) {
      expect(el(part), part).toBeNull();
    }
    await press('Escape');
    expect(el('app-toolbar')).not.toBeNull();
  });

  it('supports keyboard Mod+A select all, batch tagging, Esc clear selection, V stack toggle and Mod+Shift+N variant', async () => {
    const selection = TestBed.inject(SelectionStore);
    store.setCursor('id-IMG_0001.jpg');
    await settle();

    // Mod+A in grid selects all 12 visible photos (never folder tiles)
    await press('a', { metaKey: true });
    expect(selection.count()).toBe(12);
    expect(el('app-status-bar')?.textContent).toContain('12 of 12 selected');

    // Batch-rating all 12 photos via keyboard shortcut 5
    await press('5');
    expect(api.sidecar.calls.at(-1)?.photoIds).toHaveLength(12);
    expect(el('app-notices')?.textContent).toContain('12 photos rated 5 stars.');

    // Esc clears selection
    await press('Escape');
    expect(selection.count()).toBe(0);

    // Mod+Shift+N creates a development variant for the cursor photo
    await press('N', { metaKey: true, shiftKey: true });
    expect(store.total()).toBe(13);
    expect(store.currentPhoto()?.variant).toBe('01');

    // V toggles variant stacking
    await press('v');
    expect(store.visible()).toHaveLength(12);
    await press('v');
    expect(store.visible()).toHaveLength(13);
  });

  it('keeps Edit enabled in both the grid toolbar and the large view through the app gate', async () => {
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    const layout = TestBed.inject(LayoutStore);

    // Open large view without editor first -> viewer Edit button must be enabled, not aria-disabled
    await press('d');
    expect(viewer.open()).toBe(true);
    const viewerEdit = el<HTMLButtonElement>('app-viewer .edit-btn')!;
    expect(viewerEdit).not.toBeNull();
    expect(viewerEdit.hasAttribute('aria-disabled')).toBe(false);

    // Clicking Edit in viewer opens the editor dock; pressing E toggles it off again
    viewerEdit.click();
    await settle();
    expect(editor.active()).toBe(true);
    expect(layout.inspector()).toBe(true);
    expect(viewerEdit.getAttribute('aria-pressed')).toBe('true');

    await press('e');
    expect(editor.active()).toBe(false);
    expect(viewerEdit.getAttribute('aria-pressed')).toBe('false');

    // Back in the grid, pressing E opens viewer + editor in one step
    await press('g');
    expect(viewer.open()).toBe(false);
    await press('e');
    expect(viewer.open()).toBe(true);
    expect(editor.active()).toBe(true);
    expect(layout.inspector()).toBe(true);
  });
});
