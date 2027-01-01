import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditorPanel } from './editor-panel';
import { EditorStore } from './editor.store';

describe('EditorPanel compare controls', () => {
  async function setup() {
    const api = fakes({ host: 'desktop' });
    const list = photos(1);
    api.sidecar.seed(list);
    await openWith(api.photos, list);
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    viewer.show(list[0].id);
    editor.openEditor('edit');
    TestBed.tick();
    const fixture = TestBed.createComponent(EditorPanel);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, editor };
  }

  it('holds Original on pointerdown/pointerup and toggles Split slider on click', async () => {
    const { fixture, el, editor } = await setup();
    const [origBtn, splitBtn] = Array.from(el.querySelectorAll<HTMLButtonElement>('.compare-btn'));
    expect(origBtn).toBeTruthy();
    expect(splitBtn).toBeTruthy();

    // Press and hold Original -> previews original, release -> returns to edited
    origBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 1, bubbles: true }),
    );
    fixture.detectChanges();
    expect(editor.effectiveCompareMode()).toBe('original');
    expect(origBtn.getAttribute('aria-pressed')).toBe('true');

    origBtn.dispatchEvent(
      new PointerEvent('pointerup', { button: 0, pointerId: 1, bubbles: true }),
    );
    fixture.detectChanges();
    expect(editor.effectiveCompareMode()).toBe('off');
    expect(origBtn.getAttribute('aria-pressed')).toBe('false');

    // Keyboard Space hold on Original works the same way
    origBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    fixture.detectChanges();
    expect(editor.effectiveCompareMode()).toBe('original');
    origBtn.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
    fixture.detectChanges();
    expect(editor.effectiveCompareMode()).toBe('off');

    // Split button toggles the on-image before/after slider
    splitBtn.click();
    fixture.detectChanges();
    expect(editor.effectiveCompareMode()).toBe('split');
    expect(splitBtn.getAttribute('aria-pressed')).toBe('true');

    // Holding Original while Split is active temporarily shows full Original and restores Split
    origBtn.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, pointerId: 2, bubbles: true }),
    );
    fixture.detectChanges();
    expect(editor.effectiveCompareMode()).toBe('original');
    origBtn.dispatchEvent(
      new PointerEvent('pointerup', { button: 0, pointerId: 2, bubbles: true }),
    );
    fixture.detectChanges();
    expect(editor.effectiveCompareMode()).toBe('split');
  });
});
