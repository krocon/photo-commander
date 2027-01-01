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

  it('exposes M2 Pro stages for skinTone, glasses glare and catchlights without clobbering skinSmooth (E51)', async () => {
    const { fixture, el, editor, api } = await setup();

    // Switch to Pro tab
    const modeTabs = Array.from(el.querySelectorAll<HTMLButtonElement>('.mode-tab'));
    modeTabs[1].click();
    fixture.detectChanges();

    const stages = Array.from(el.querySelectorAll<HTMLButtonElement>('.stage-btn'));
    expect(stages.length).toBe(12);

    // Run skinSmooth, then skinTone, glasses, catchlight -> all coexist canonically
    await editor.runPortraitStage('skin');
    await editor.runPortraitStage('skinTone');
    await editor.runPortraitStage('glasses');
    await editor.runPortraitStage('catchlight');
    fixture.detectChanges();

    const targets = api.sidecar.detectMaskCalls.map((c) => c.target);
    expect(targets).toEqual(['skin', 'skinTone', 'glasses', 'catchlight']);
    expect(editor.ops().filter((o) => o.op === 'masked')).toHaveLength(4);
    expect(editor.ops().some((o) => o.params['retouchRole'] === 'glasses')).toBe(true);
    expect(editor.ops().some((o) => o.params['retouchRole'] === 'catchlight')).toBe(true);
  });

  it('runs M3 Auto-Headshot Framing and Series Look Matching cleanly (A83, A84, E53, E54)', async () => {
    const { fixture, el, editor, selection, api, list } = await setup();

    // Select 4:5 Social headshot preset and frame current photo
    const presets = Array.from(el.querySelectorAll<HTMLButtonElement>('.headshot-preset-btn'));
    expect(presets).toHaveLength(4);
    presets[1].click();
    fixture.detectChanges();
    expect(editor.headshotPreset()).toBe('portrait4x5');

    el.querySelector<HTMLButtonElement>('.headshot-apply-btn')!.click();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(api.sidecar.headshotFramingCalls).toHaveLength(1);
    expect(api.sidecar.headshotFramingCalls[0].preset).toBe('portrait4x5');
    expect(editor.ops().some((o) => o.op === 'crop')).toBe(true);

    // Mark current photo as series reference, select both photos, and match look
    el.querySelector<HTMLButtonElement>('.series-ref-btn')!.click();
    fixture.detectChanges();
    expect(editor.seriesReference()?.photoId).toBe(list[0].id);
    expect(el.querySelector('.series-ref-label')?.textContent).toContain(list[0].name);

    selection.toggle(list[0].id);
    selection.toggle(list[1].id);
    fixture.detectChanges();

    el.querySelector<HTMLButtonElement>('.series-match-btn')!.click();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(api.sidecar.seriesMatchCalls).toHaveLength(1);
    expect(api.sidecar.seriesMatchCalls[0].referencePhotoId).toBe(list[0].id);
    expect(api.sidecar.seriesMatchCalls[0].targetPhotoIds).toEqual([list[0].id, list[1].id]);
  });

  it('separates background locally and exposes bokeh blur, radius, exposure & saturation sliders', async () => {
    const { api, editor, fixture, el } = await setup();

    el.querySelector<HTMLButtonElement>('.bokeh-separate-btn')!.click();
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls.some((c) => c.target === 'portraitBokeh')).toBe(true);
    expect(editor.activeBokehOp()?.op).toBe('portraitBokeh');
    const blurInput = el.querySelector<HTMLInputElement>('#pc-portrait-bokeh-blur')!;
    expect(blurInput).not.toBeNull();
    blurInput.value = '65';
    blurInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(editor.bokehParams().blur).toBe(65);
  });
});
