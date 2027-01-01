import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditorStore } from './editor.store';
import { MaskPanel } from './mask-panel';

describe('MaskPanel', () => {
  async function setup() {
    const api = fakes({ host: 'desktop' });
    const list = photos(2);
    await openWith(api.photos, list);
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    viewer.show(list[0].id);
    editor.openEditor('edit');
    editor.maskSectionOpen.set(true);
    TestBed.tick();
    const fixture = TestBed.createComponent(MaskPanel);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, editor, api };
  }

  it('shows quick-start buttons and renders the 3-slider teeth UI after detection (E35, E36)', async () => {
    const { fixture, el, editor } = await setup();
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('.quick-btn'));
    expect(buttons).toHaveLength(4);

    // Click "+ Teeth" -> enters seed mode
    buttons[0].click();
    fixture.detectChanges();
    expect(editor.maskTool()).toBe('teethSeed');

    // Run seed detection -> 3 specialized teeth sliders appear
    await editor.detectTeethAtSeed(0.5, 0.5);
    fixture.detectChanges();

    expect(el.querySelector('#pc-mask-yellow')).not.toBeNull();
    expect(el.querySelector('#pc-mask-lift')).not.toBeNull();
    expect(el.querySelector('#pc-mask-warmth')).not.toBeNull();
    expect(el.querySelector('#pc-mask-opacity')).not.toBeNull();

    // Update yellowReduce slider
    const yellow = el.querySelector<HTMLInputElement>('#pc-mask-yellow')!;
    yellow.value = '60';
    yellow.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const subs = editor.activeMask()!.params['ops'] as {
      op: string;
      params: Record<string, unknown>;
    }[];
    expect(subs.find((s) => s.op === 'neutralize')?.params['yellowReduce']).toBe(60);
  });

  it('shows generic sliders for a radial mask and supports shape hover preview (E39)', async () => {
    const { fixture, el, editor } = await setup();
    editor.createRadialMask();
    fixture.detectChanges();

    // Non-teeth mask shows generic exposure slider directly
    expect(el.querySelector('#pc-mloc-exposure-ev')).not.toBeNull();
    const shapeItem = el.querySelector<HTMLElement>('.shape-item')!;
    shapeItem.dispatchEvent(new PointerEvent('pointerenter'));
    expect(editor.hoveredShapeId()).toBeTruthy();
    shapeItem.dispatchEvent(new PointerEvent('pointerleave'));
    expect(editor.hoveredShapeId()).toBeNull();
  });
});
