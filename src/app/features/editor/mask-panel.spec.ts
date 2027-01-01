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
    expect(buttons).toHaveLength(5);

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

    // Update yellowReduce slider -> updates yellowReduce + proportional redReduce
    const yellow = el.querySelector<HTMLInputElement>('#pc-mask-yellow')!;
    yellow.value = '60';
    yellow.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    // Update brightness slider -> updates both neutralize.lift and paired exposure.ev
    const lift = el.querySelector<HTMLInputElement>('#pc-mask-lift')!;
    lift.value = '80';
    lift.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const subs = editor.activeMask()!.params['ops'] as {
      op: string;
      params: Record<string, unknown>;
    }[];
    expect(subs.find((s) => s.op === 'neutralize')?.params['yellowReduce']).toBe(60);
    expect(subs.find((s) => s.op === 'neutralize')?.params['redReduce']).toBe(18);
    expect(subs.find((s) => s.op === 'neutralize')?.params['lift']).toBe(80);
    expect(subs.find((s) => s.op === 'exposure')?.params['ev']).toBe(0.52);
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

  it('triggers zero-click auto teeth detection for group photos via the primary button (M4, E39)', async () => {
    const { fixture, el, editor, api } = await setup();
    const requests: Parameters<NonNullable<typeof api.sidecar.detectResponder>>[0][] = [];
    api.sidecar.detectResponder = async (req) => {
      requests.push(req);
      return {
        method: 'autoFace',
        regions: [
          {
            id: 'teeth_1',
            label: 'Teeth',
            confidence: 0.92,
            bounds: { x: 0.2, y: 0.4, width: 0.08, height: 0.04 },
            shape: {
              id: 'sh_teeth_1',
              kind: 'polygon',
              mode: 'add',
              enabled: true,
              strength: 1,
              feather: 0.004,
              points: [
                [0.2, 0.4],
                [0.28, 0.4],
                [0.28, 0.44],
                [0.2, 0.44],
              ],
            },
            range: { l: { min: 0.25, max: 0.92, feather: 0.08 }, a: { max: 0.07, feather: 0.025 } },
            floorB: 0.02,
          },
          {
            id: 'teeth_2',
            label: 'Teeth 2',
            confidence: 0.89,
            bounds: { x: 0.6, y: 0.42, width: 0.08, height: 0.04 },
            shape: {
              id: 'sh_teeth_2',
              kind: 'polygon',
              mode: 'add',
              enabled: true,
              strength: 1,
              feather: 0.004,
              points: [
                [0.6, 0.42],
                [0.68, 0.42],
                [0.68, 0.46],
                [0.6, 0.46],
              ],
            },
            range: { l: { min: 0.25, max: 0.92, feather: 0.08 }, a: { max: 0.07, feather: 0.025 } },
            floorB: 0.02,
          },
        ],
        suggestedOp: {
          id: 'op_teeth_1',
          op: 'masked',
          enabled: true,
          label: 'Teeth whitening',
          params: {
            role: 'teeth',
            opacity: 100,
            invert: false,
            mask: {
              shapes: [
                {
                  id: 'sh_teeth_1',
                  kind: 'polygon',
                  mode: 'add',
                  enabled: true,
                  strength: 1,
                  feather: 0.004,
                  points: [
                    [0.2, 0.4],
                    [0.28, 0.4],
                    [0.28, 0.44],
                    [0.2, 0.44],
                  ],
                },
                {
                  id: 'sh_teeth_2',
                  kind: 'polygon',
                  mode: 'add',
                  enabled: true,
                  strength: 1,
                  feather: 0.004,
                  points: [
                    [0.6, 0.42],
                    [0.68, 0.42],
                    [0.68, 0.46],
                    [0.6, 0.46],
                  ],
                },
              ],
            },
            ops: [
              {
                id: 'sub_1',
                op: 'neutralize',
                enabled: true,
                params: {
                  yellowReduce: 35,
                  redReduce: 0,
                  floorB: 0.02,
                  warmthPreserve: 40,
                  lift: 15,
                },
              },
            ],
          },
        },
      };
    };

    const autoBtn = el.querySelector<HTMLButtonElement>('.auto-btn')!;
    expect(autoBtn).not.toBeNull();
    autoBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(requests).toHaveLength(1);
    expect(requests[0].seeds).toBeUndefined();
    expect(editor.activeMask()?.params['role']).toBe('teeth');
    expect(el.querySelectorAll('.shape-item')).toHaveLength(2);
  });

  it('triggers zero-click auto eye detection and renders the 4-slider eyes UI (Design 010 M1, E42)', async () => {
    const { fixture, el, editor, api } = await setup();
    const autoEyesBtn = el.querySelector<HTMLButtonElement>('.auto-eyes-btn')!;
    expect(autoEyesBtn).not.toBeNull();
    autoEyesBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls).toHaveLength(1);
    expect(api.sidecar.detectMaskCalls[0].target).toBe('eyes');
    expect(api.sidecar.detectMaskCalls[0].seeds).toBeUndefined();
    expect(editor.activeMask()?.params['role']).toBe('eyes');

    expect(el.querySelector('#pc-mask-eyes-clear')).not.toBeNull();
    expect(el.querySelector('#pc-mask-eyes-lift')).not.toBeNull();
    expect(el.querySelector('#pc-mask-eyes-clarity')).not.toBeNull();
    expect(el.querySelector('#pc-mask-eyes-warmth')).not.toBeNull();

    // Update combined sclera-clear slider -> updates redReduce + proportional yellowReduce
    const clear = el.querySelector<HTMLInputElement>('#pc-mask-eyes-clear')!;
    clear.value = '50';
    clear.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    // Update iris clarity slider -> updates sharpen.amount
    const clarity = el.querySelector<HTMLInputElement>('#pc-mask-eyes-clarity')!;
    clarity.value = '40';
    clarity.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const subs = editor.activeMask()!.params['ops'] as {
      op: string;
      params: Record<string, unknown>;
    }[];
    const neut = subs.find((s) => s.op === 'neutralize')?.params;
    expect(neut?.['redReduce']).toBe(50);
    expect(neut?.['yellowReduce']).toBe(30);
    const sharp = subs.find((s) => s.op === 'sharpen')?.params;
    expect(sharp?.['amount']).toBe(40);
    expect(sharp?.['radius']).toBe(0.7);
  });

  it('triggers auto skin & under-eye detection and renders specialized sliders (Design 010 M3)', async () => {
    const { fixture, el, editor, api } = await setup();

    // Auto skin
    el.querySelector<HTMLButtonElement>('.auto-skin-btn')!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls.at(-1)?.target).toBe('skin');
    expect(editor.activeMask()?.params['retouchRole']).toBe('skin');
    expect(el.querySelector('#pc-mask-skin-smooth')).not.toBeNull();
    expect(el.querySelector('#pc-mask-skin-tex')).not.toBeNull();

    const smooth = el.querySelector<HTMLInputElement>('#pc-mask-skin-smooth')!;
    smooth.value = '55';
    smooth.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const skinSubs = editor.activeMask()!.params['ops'] as {
      op: string;
      params: Record<string, unknown>;
    }[];
    expect(skinSubs.find((s) => s.op === 'skinSmooth')?.params['smoothness']).toBe(55);

    // Auto under-eyes
    el.querySelector<HTMLButtonElement>('.auto-undereyes-btn')!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls.at(-1)?.target).toBe('underEyes');
    expect(editor.activeMask()?.params['retouchRole']).toBe('underEyes');
    expect(el.querySelector('#pc-mask-ue-bright')).not.toBeNull();
    expect(el.querySelector('#pc-mask-ue-color')).not.toBeNull();

    const bright = el.querySelector<HTMLInputElement>('#pc-mask-ue-bright')!;
    bright.value = '40';
    bright.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const ueSubs = editor.activeMask()!.params['ops'] as {
      op: string;
      params: Record<string, unknown>;
    }[];
    expect(ueSubs.find((s) => s.op === 'shadows')?.params['value']).toBe(40);
  });

  it('triggers auto wrinkle detection with 5 toggleable zones and stage hover (Design 010 M4)', async () => {
    const { fixture, el, editor, api } = await setup();

    el.querySelector<HTMLButtonElement>('.auto-wrinkles-btn')!.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls.at(-1)?.target).toBe('wrinkles');
    expect(editor.activeMask()?.params['retouchRole']).toBe('wrinkles');

    const chips = Array.from(el.querySelectorAll<HTMLButtonElement>('.zone-chip'));
    expect(chips).toHaveLength(5);

    // Hovering crow's feet chip sets zone hover prefix on store
    chips[2].dispatchEvent(new MouseEvent('mouseenter'));
    expect(editor.hoveredShapeId()).toBe('zone:sh_wr_crows_');
    chips[2].dispatchEvent(new MouseEvent('mouseleave'));
    expect(editor.hoveredShapeId()).toBeNull();

    // Clicking crow's feet chip disables both left and right crow's feet shapes
    chips[2].click();
    fixture.detectChanges();
    const shapes = (
      editor.activeMask()!.params['mask'] as { shapes: { id: string; enabled?: boolean }[] }
    ).shapes;
    const crows = shapes.filter((s) => s.id.startsWith('sh_wr_crows_'));
    expect(crows).toHaveLength(2);
    expect(crows.every((s) => s.enabled === false)).toBe(true);

    // Strength slider updates wrinkleReduce sub-op
    const strength = el.querySelector<HTMLInputElement>('#pc-mask-wr-strength')!;
    strength.value = '55';
    strength.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    const wrSubs = editor.activeMask()!.params['ops'] as {
      op: string;
      params: Record<string, unknown>;
    }[];
    expect(wrSubs.find((s) => s.op === 'wrinkleReduce')?.params['strength']).toBe(55);
  });
});
