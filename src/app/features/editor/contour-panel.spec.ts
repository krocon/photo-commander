import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { ViewerStore } from '../viewer/viewer.store';
import { ContourPanel } from './contour-panel';
import { EditorStore } from './editor.store';

describe('ContourPanel (Design 010 M5)', () => {
  async function setup() {
    const api = fakes({ host: 'desktop' });
    const list = photos(2);
    await openWith(api.photos, list);
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    viewer.show(list[0].id);
    editor.openEditor('edit');
    editor.contourSectionOpen.set(true);
    TestBed.tick();
    const fixture = TestBed.createComponent(ContourPanel);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, editor, api };
  }

  it('detects multiple faces, selects faces independently, updates sliders and resets', async () => {
    const { fixture, el, editor, api } = await setup();

    el.querySelector<HTMLButtonElement>('.detect-btn')!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls.at(-1)?.target).toBe('faceContour');
    expect(editor.contourFaces()).toHaveLength(2);

    const tabs = Array.from(el.querySelectorAll<HTMLButtonElement>('.face-chip'));
    expect(tabs).toHaveLength(2);

    // Adjust jawSlim on face 1
    const jaw = el.querySelector<HTMLInputElement>('#pc-contour-jawSlim')!;
    jaw.value = '42';
    jaw.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(editor.contourFaces()[0].sliders?.jawSlim).toBe(42);
    expect(editor.contourFaces()[1].sliders?.jawSlim).toBeUndefined();

    // Switch to face 2 and adjust smile
    tabs[1].click();
    fixture.detectChanges();
    const smile = el.querySelector<HTMLInputElement>('#pc-contour-smile')!;
    smile.value = '30';
    smile.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(editor.contourFaces()[1].sliders?.smile).toBe(30);
    expect(editor.contourFaces()[0].sliders?.jawSlim).toBe(42);

    // Reset face 2 clears only face 2's sliders
    el.querySelector<HTMLButtonElement>('.reset-face-btn')!.click();
    fixture.detectChanges();
    expect(editor.contourFaces()[1].sliders?.smile).toBeUndefined();
    expect(editor.contourFaces()[0].sliders?.jawSlim).toBe(42);
  });
});
