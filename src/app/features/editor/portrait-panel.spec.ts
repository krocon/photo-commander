import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditorStore } from './editor.store';
import { PortraitPanel } from './portrait-panel';

describe('PortraitPanel (Design 010 M6)', () => {
  async function setup() {
    const api = fakes({ host: 'desktop' });
    const list = photos(2);
    api.sidecar.seed(list);
    await openWith(api.photos, list);
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    const selection = TestBed.inject(SelectionStore);
    viewer.show(list[0].id);
    editor.openEditor('edit');
    editor.portraitSectionOpen.set(true);
    TestBed.tick();
    const fixture = TestBed.createComponent(PortraitPanel);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, editor, selection, api, list };
  }

  it('runs 1-click quick portrait, exposes person filter and respects quick toggles', async () => {
    const { fixture, el, editor, api } = await setup();

    // Disable teeth quick toggle before running quick portrait
    editor.setPortraitQuickToggle('teeth', false);
    fixture.detectChanges();

    el.querySelector<HTMLButtonElement>('.quick-run-btn')!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls.at(-1)?.target).toBe('quickPortrait');
    expect(editor.portraitFaces()).toHaveLength(2);
    // Teeth op was filtered out while spotHeal, skin, underEyes, eyes were inserted canonically
    expect(editor.ops().some((o) => o.op === 'spotHeal')).toBe(true);
    expect(editor.ops().some((o) => o.op === 'masked' && o.params['role'] === 'teeth')).toBe(false);

    // Group-photo person chips render (All + Face 1 + Face 2)
    const chips = Array.from(el.querySelectorAll<HTMLButtonElement>('.person-chip'));
    expect(chips).toHaveLength(3);
    chips[1].click();
    fixture.detectChanges();
    expect(editor.portraitSelectedFaces()).toEqual([0]);
  });

  it('switches to Pro mode, runs Beauty Suite, creates a retouch variant and runs Smart Batch', async () => {
    const { fixture, el, editor, selection, api, list } = await setup();

    // Switch to Pro tab & pick Studio style
    const modeTabs = Array.from(el.querySelectorAll<HTMLButtonElement>('.mode-tab'));
    modeTabs[1].click();
    fixture.detectChanges();
    const styleChips = Array.from(el.querySelectorAll<HTMLButtonElement>('.style-chip'));
    styleChips[1].click();
    fixture.detectChanges();
    expect(editor.portraitStyle()).toBe('studio');

    // Run Pro Beauty Suite (incl. 3D Dodge & Burn)
    el.querySelector<HTMLButtonElement>('.pro-run-btn')!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    expect(api.sidecar.detectMaskCalls.at(-1)?.target).toBe('beautySuite');
    expect(api.sidecar.detectMaskCalls.at(-1)?.style).toBe('studio');
    expect(editor.ops().some((o) => o.params['retouchRole'] === 'dodge')).toBe(true);
    expect(editor.ops().some((o) => o.params['retouchRole'] === 'burn')).toBe(true);

    // 1-click Retouch Variant creates a numbered variant sidecar without touching original
    el.querySelector<HTMLButtonElement>('.variant-btn')!.click();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(api.sidecar.createCalls).toHaveLength(1);

    // Smart Portrait Batch applies individually across multi-selection
    selection.toggle(list[0].id);
    selection.toggle(list[1].id);
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('.batch-btn')!.click();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(api.sidecar.portraitProfileCalls).toHaveLength(1);
    expect(api.sidecar.portraitProfileCalls[0].photoIds).toEqual([list[0].id, list[1].id]);
    expect(api.sidecar.portraitProfileCalls[0].style).toBe('studio');
  });
});
