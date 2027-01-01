import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import type {
  EditOp,
  MaskShape,
  OklabRange,
  OklabRangeBand,
} from '../../core/sidecar/sidecar.models';
import { Icon } from '../../shared/icon';
import { KnownOpType, readMaskRange, readMaskShapes, readMaskSubOps } from './action-chain.logic';
import {
  clamp,
  DEFAULT_NEUTRALIZE_WARMTH_PRESERVE,
  DEFAULT_RANGE_FEATHER,
  DEFAULT_SKIN_EDGE_PROTECT,
  DEFAULT_SKIN_RADIUS,
  DEFAULT_SKIN_TEXTURE_PRESERVE,
  DEFAULT_SKIN_TONE_TARGET_CHROMA,
  DEFAULT_SKIN_TONE_TARGET_HUE_RAD,
  DEFAULT_WRINKLE_COLOR_EVEN,
  DEFAULT_WRINKLE_DEPTH_PROTECT,
  DEFAULT_WRINKLE_RADIUS,
  DEFAULT_WRINKLE_TEXTURE_PRESERVE,
} from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore } from './editor.store';

interface LocalSliderDef {
  readonly op: KnownOpType;
  readonly paramKey: string;
  readonly labelKey:
    | 'exposure'
    | 'contrast'
    | 'highlights'
    | 'shadows'
    | 'temperature'
    | 'saturation'
    | 'sharpenAmount';
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly neutral: number;
  readonly format: 'ev' | 'int';
}

const LOCAL_SLIDERS: readonly LocalSliderDef[] = [
  {
    op: 'exposure',
    paramKey: 'ev',
    labelKey: 'exposure',
    min: -4,
    max: 4,
    step: 0.05,
    neutral: 0,
    format: 'ev',
  },
  {
    op: 'contrast',
    paramKey: 'value',
    labelKey: 'contrast',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
  {
    op: 'highlights',
    paramKey: 'value',
    labelKey: 'highlights',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
  {
    op: 'shadows',
    paramKey: 'value',
    labelKey: 'shadows',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
  {
    op: 'whiteBalance',
    paramKey: 'temperature',
    labelKey: 'temperature',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
  {
    op: 'saturation',
    paramKey: 'value',
    labelKey: 'saturation',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
  {
    op: 'sharpen',
    paramKey: 'amount',
    labelKey: 'sharpenAmount',
    min: 0,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
];

/**
 * Masks panel inside the Editor's collapsible "Masks" section (`E35`–`E37`, `E39`):
 * quick-start buttons (`+ Teeth`, `+ Brush`, `+ Radial`, `+ Gradient`), mask list,
 * specialized 3-slider teeth workflow (`role: 'teeth'`), generic local adjustments, and Oklab
 * color/luminance range gating.
 */
@Component({
  selector: 'app-mask-panel',
  imports: [Icon],
  templateUrl: './mask-panel.html',
  styleUrl: './mask-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MaskPanel {
  protected readonly editor = inject(EditorStore);
  protected readonly t = EDITOR_TEXTS;
  protected readonly localSliders = LOCAL_SLIDERS;

  protected readonly moreOpen = signal(false);
  protected readonly rangeOpen = signal(false);
  protected readonly renamingId = signal<string | null>(null);
  protected readonly renameDraft = signal('');

  private readonly firstBtn = viewChild<ElementRef<HTMLButtonElement>>('firstBtn');

  protected readonly activeMask = this.editor.activeMask;

  protected readonly activeRole = computed(() => {
    const m = this.activeMask();
    const role = m?.params['role'];
    return typeof role === 'string' ? role : 'custom';
  });

  protected readonly activeRetouchRole = computed(() => {
    const m = this.activeMask();
    const rr = m?.params['retouchRole'];
    return typeof rr === 'string' ? rr : null;
  });

  protected readonly isTeethMask = computed(() => this.activeRole() === 'teeth');
  protected readonly isEyesMask = computed(
    () =>
      this.activeRole() === 'eyes' &&
      this.activeRetouchRole() !== 'iris' &&
      this.activeRetouchRole() !== 'catchlight',
  );
  protected readonly hasSkinSmoothSub = computed(() => {
    const m = this.activeMask();
    return m ? readMaskSubOps(m).some((s) => s.op === 'skinSmooth') : false;
  });
  protected readonly hasSkinToneSub = computed(() => {
    const m = this.activeMask();
    return m ? readMaskSubOps(m).some((s) => s.op === 'skinTone') : false;
  });
  protected readonly isSkinToneMask = computed(
    () => this.hasSkinToneSub() && !this.hasSkinSmoothSub(),
  );
  protected readonly isSkinMask = computed(
    () => this.activeRetouchRole() === 'skin' && !this.isSkinToneMask(),
  );
  protected readonly isUnderEyesMask = computed(() => this.activeRetouchRole() === 'underEyes');
  protected readonly isWrinklesMask = computed(() => this.activeRetouchRole() === 'wrinkles');
  protected readonly isGlassesMask = computed(() => this.activeRetouchRole() === 'glasses');
  protected readonly isCatchlightMask = computed(() => this.activeRetouchRole() === 'catchlight');
  protected readonly isSpecializedMask = computed(
    () =>
      this.isTeethMask() ||
      this.isEyesMask() ||
      this.isSkinMask() ||
      this.isSkinToneMask() ||
      this.isUnderEyesMask() ||
      this.isWrinklesMask() ||
      this.isGlassesMask() ||
      this.isCatchlightMask(),
  );

  protected readonly skinToneParams = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'skinTone') : undefined;
    const p = sub?.params ?? {};
    const n = (k: string, d: number) =>
      typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] : d;
    return {
      uniformity: n('uniformity', 0),
      rednessReduce: n('rednessReduce', 0),
      targetHueRad: n('targetHueRad', DEFAULT_SKIN_TONE_TARGET_HUE_RAD),
      targetChroma: n('targetChroma', DEFAULT_SKIN_TONE_TARGET_CHROMA),
      hueShift: n('hueShift', 0),
      protectLips: p['protectLips'] !== false,
    };
  });

  protected readonly glassesHighlights = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'highlights') : undefined;
    const v = sub?.params['value'];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  });

  protected readonly catchlightExposure = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'exposure') : undefined;
    const v = sub?.params['ev'];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  });

  protected readonly catchlightWhites = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'whites') : undefined;
    const v = sub?.params['value'];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  });

  protected readonly wrinkleReduceParams = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'wrinkleReduce') : undefined;
    const p = sub?.params ?? {};
    const n = (k: string, d: number) =>
      typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] : d;
    return {
      strength: n('strength', 0),
      radius: n('radius', DEFAULT_WRINKLE_RADIUS),
      depthProtect: n('depthProtect', DEFAULT_WRINKLE_DEPTH_PROTECT),
      texturePreserve: n('texturePreserve', DEFAULT_WRINKLE_TEXTURE_PRESERVE),
      colorEven: n('colorEven', DEFAULT_WRINKLE_COLOR_EVEN),
    };
  });

  protected readonly wrinkleZones = computed(() => {
    if (!this.isWrinklesMask()) return [];
    const shapes = this.activeShapes();
    const defs = [
      { key: 'forehead', prefix: 'sh_wr_forehead_', label: this.t.maskWrinkleZoneForehead },
      { key: 'frown', prefix: 'sh_wr_frown_', label: this.t.maskWrinkleZoneFrown },
      { key: 'crows', prefix: 'sh_wr_crows_', label: this.t.maskWrinkleZoneCrowsFeet },
      { key: 'nasolabial', prefix: 'sh_wr_nasolabial_', label: this.t.maskWrinkleZoneNasolabial },
      { key: 'marionette', prefix: 'sh_wr_marionette_', label: this.t.maskWrinkleZoneMarionette },
    ];
    return defs
      .map((d) => {
        const matched = shapes.filter((s) => s.id.startsWith(d.prefix));
        if (matched.length === 0) return null;
        return {
          ...d,
          enabled: matched.some((s) => s.enabled !== false),
        };
      })
      .filter((z): z is NonNullable<typeof z> => z !== null);
  });

  protected readonly skinSmoothParams = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'skinSmooth') : undefined;
    const p = sub?.params ?? {};
    const n = (k: string, d: number) =>
      typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] : d;
    return {
      smoothness: n('smoothness', 0),
      texturePreserve: n('texturePreserve', DEFAULT_SKIN_TEXTURE_PRESERVE),
      colorEvenness: n('colorEvenness', 0),
      shineReduce: n('shineReduce', 0),
      radius: n('radius', DEFAULT_SKIN_RADIUS),
      edgeProtect: n('edgeProtect', DEFAULT_SKIN_EDGE_PROTECT),
    };
  });

  protected readonly underEyeShadows = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'shadows') : undefined;
    const v = sub?.params['value'];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  });

  protected readonly eyeClarityAmount = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'sharpen') : undefined;
    const v = sub?.params['amount'];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  });

  protected readonly activeOpacity = computed(() => {
    const v = this.activeMask()?.params['opacity'];
    return typeof v === 'number' && Number.isFinite(v) ? v : 100;
  });

  protected readonly activeInvert = computed(() => Boolean(this.activeMask()?.params['invert']));

  protected readonly activeShapes = computed<readonly MaskShape[]>(() => {
    const m = this.activeMask();
    return m ? readMaskShapes(m) : [];
  });

  protected readonly hasRadialShape = computed(() =>
    this.activeShapes().some((s) => s.kind === 'radial'),
  );
  protected readonly hasLinearShape = computed(() =>
    this.activeShapes().some((s) => s.kind === 'linear'),
  );

  protected readonly neutralizeParams = computed(() => {
    const m = this.activeMask();
    const sub = m ? readMaskSubOps(m).find((s) => s.op === 'neutralize') : undefined;
    const p = sub?.params ?? {};
    const n = (k: string, d: number) =>
      typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] : d;
    return {
      yellowReduce: n('yellowReduce', 0),
      redReduce: n('redReduce', 0),
      floorB: n('floorB', 0),
      warmthPreserve: n('warmthPreserve', DEFAULT_NEUTRALIZE_WARMTH_PRESERVE),
      lift: n('lift', 0),
    };
  });

  protected readonly activeRange = computed<OklabRange>(() => {
    const m = this.activeMask();
    return (m ? readMaskRange(m) : null) ?? {};
  });

  protected readonly overlayStyleLabel = computed(() => {
    switch (this.editor.maskOverlayStyle()) {
      case 'red':
        return this.t.maskOverlayRed;
      case 'cyan':
        return this.t.maskOverlayCyan;
      case 'alpha':
        return this.t.maskOverlayAlpha;
    }
  });

  protected readonly brushToolActive = computed(
    () => this.editor.maskTool() === 'brushAdd' || this.editor.maskTool() === 'brushSubtract',
  );
  protected readonly brushSizeUnits = computed(() => Math.round(this.editor.brushRadius() * 1000));
  protected readonly brushSoftPct = computed(() => Math.round(this.editor.brushSoftness() * 100));

  constructor() {
    effect(() => {
      const tick = this.editor.maskSectionFocusTick();
      if (tick > 0) {
        queueMicrotask(() => this.firstBtn()?.nativeElement.focus());
      }
    });
  }

  protected maskDisplayName(op: EditOp, index: number): string {
    if (op.label?.trim()) return op.label;
    if (op.params['role'] === 'teeth') return this.t.maskDefaultTeethLabel;
    if (op.params['role'] === 'eyes') {
      if (op.params['retouchRole'] === 'iris') return this.t.maskDefaultIrisLabel;
      if (op.params['retouchRole'] === 'catchlight') return this.t.maskDefaultCatchlightLabel;
      return this.t.maskDefaultEyesLabel;
    }
    if (op.params['retouchRole'] === 'skin') {
      const subs = readMaskSubOps(op);
      if (subs.some((s) => s.op === 'skinTone') && !subs.some((s) => s.op === 'skinSmooth')) {
        return this.t.maskDefaultSkinToneLabel;
      }
      return this.t.maskDefaultSkinLabel;
    }
    if (op.params['retouchRole'] === 'underEyes') return this.t.maskDefaultUnderEyesLabel;
    if (op.params['retouchRole'] === 'wrinkles') return this.t.maskDefaultWrinklesLabel;
    if (op.params['retouchRole'] === 'glasses') return this.t.maskDefaultGlassesLabel;
    if (op.params['retouchRole'] === 'catchlight') return this.t.maskDefaultCatchlightLabel;
    if (op.params['retouchRole'] === 'lips') return this.t.maskDefaultLipsLabel;
    if (op.params['retouchRole'] === 'dodge') return this.t.maskDefaultDodgeLabel;
    if (op.params['retouchRole'] === 'burn') return this.t.maskDefaultBurnLabel;
    return this.t.maskDefaultLabel(index + 1);
  }

  protected shapeLabel(shape: MaskShape): string {
    switch (shape.kind) {
      case 'polygon':
        return this.t.maskShapePolygon;
      case 'brush':
        return shape.mode === 'subtract' ? this.t.maskShapeBrushSub : this.t.maskShapeBrushAdd;
      case 'radial':
        return this.t.maskShapeRadial;
      case 'linear':
        return this.t.maskShapeLinear;
    }
  }

  protected startRename(op: EditOp, index: number): void {
    if (!this.editor.writable()) return;
    this.renamingId.set(op.id);
    this.renameDraft.set(this.maskDisplayName(op, index));
  }

  protected commitRename(opId: string): void {
    if (this.renamingId() !== opId) return;
    const next = this.renameDraft().trim();
    this.renamingId.set(null);
    if (next) this.editor.updateMaskMeta(opId, { label: next });
  }

  protected cancelRename(): void {
    this.renamingId.set(null);
  }

  protected onOpacityInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    this.editor.updateMaskMeta(m.id, { opacity: raw });
  }

  protected resetOpacity(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskMeta(m.id, { opacity: 100 });
  }

  protected toggleInvert(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskMeta(m.id, { invert: !this.activeInvert() });
  }

  protected onTeethYellowInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const yellowReduce = clamp(Math.round(raw), 0, 100);
    const redReduce = clamp(Math.round(yellowReduce * 0.3), 0, 100);
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, yellowReduce, redReduce });
  }

  protected resetTeethYellow(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, yellowReduce: 65, redReduce: 20 });
  }

  /**
   * Teeth brightness slider (`E36`): drives `neutralize.lift` together with a paired linear
   * `exposure` boost inside the Oklab-gated teeth mask so bright enamel lifts visibly.
   */
  protected onTeethLiftInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const lift = clamp(Math.round(raw), -50, 100);
    const ev = Math.round(lift * 0.0065 * 1000) / 1000;
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOps(m.id, [
      ['neutralize', { ...cur, lift }],
      ['exposure', { ev }],
    ]);
  }

  protected resetTeethLift(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOps(m.id, [
      ['neutralize', { ...cur, lift: 45 }],
      ['exposure', { ev: 0.29 }],
    ]);
  }

  protected onNeutralizeInput(
    key: 'yellowReduce' | 'redReduce' | 'floorB' | 'warmthPreserve' | 'lift',
    event: Event,
  ): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, [key]: raw });
  }

  protected resetNeutralize(
    key: 'yellowReduce' | 'redReduce' | 'floorB' | 'warmthPreserve' | 'lift',
    fallback: number,
  ): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, [key]: fallback });
  }

  /**
   * Combined sclera-clearing slider for Eyes (`E42`): clears redness (`redReduce`) alongside
   * proportional ambient-safe yellow reduction (`yellowReduce ≈ 0.6 * redReduce`).
   */
  protected onEyesClearInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const cur = this.neutralizeParams();
    const redReduce = clamp(Math.round(raw), 0, 100);
    const yellowReduce = clamp(Math.round(redReduce * 0.6), 0, 100);
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, redReduce, yellowReduce });
  }

  protected resetEyesClear(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, redReduce: 35, yellowReduce: 20 });
  }

  protected onEyesClarityInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const existing = readMaskSubOps(m).find((s) => s.op === 'sharpen')?.params ?? {};
    const radius =
      typeof existing['radius'] === 'number' && Number.isFinite(existing['radius'])
        ? existing['radius']
        : 0.7;
    this.editor.updateMaskSubOp(m.id, 'sharpen', { amount: clamp(raw, 0, 100), radius });
  }

  protected resetEyesClarity(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskSubOp(m.id, 'sharpen', { amount: 25, radius: 0.7 });
  }

  protected onSkinSmoothInput(
    key:
      'smoothness' | 'texturePreserve' | 'colorEvenness' | 'shineReduce' | 'radius' | 'edgeProtect',
    event: Event,
  ): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const cur = this.skinSmoothParams();
    this.editor.updateMaskSubOp(m.id, 'skinSmooth', { ...cur, [key]: raw });
  }

  protected resetSkinSmooth(
    key:
      'smoothness' | 'texturePreserve' | 'colorEvenness' | 'shineReduce' | 'radius' | 'edgeProtect',
    fallback: number,
  ): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.skinSmoothParams();
    this.editor.updateMaskSubOp(m.id, 'skinSmooth', { ...cur, [key]: fallback });
  }

  protected onUnderEyeBrightenInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const shadowsVal = clamp(Math.round(raw), 0, 60);
    this.editor.updateMaskSubOp(m.id, 'shadows', { value: shadowsVal });
    const np = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', {
      ...np,
      lift: clamp(Math.round(shadowsVal * 0.8), 0, 60),
    });
  }

  protected resetUnderEyeBrighten(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskSubOp(m.id, 'shadows', { value: 22 });
    const np = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...np, lift: 18 });
  }

  protected onWrinkleReduceInput(
    key: 'strength' | 'radius' | 'depthProtect' | 'texturePreserve' | 'colorEven',
    event: Event,
  ): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const cur = this.wrinkleReduceParams();
    this.editor.updateMaskSubOp(m.id, 'wrinkleReduce', { ...cur, [key]: raw });
  }

  protected resetWrinkleReduce(
    key: 'strength' | 'radius' | 'depthProtect' | 'texturePreserve' | 'colorEven',
    fallback: number,
  ): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.wrinkleReduceParams();
    this.editor.updateMaskSubOp(m.id, 'wrinkleReduce', { ...cur, [key]: fallback });
  }

  protected toggleWrinkleZone(prefix: string, currentEnabled: boolean): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.setMaskZoneEnabled(m.id, prefix, !currentEnabled);
  }

  protected localSliderValue(def: LocalSliderDef): number {
    const m = this.activeMask();
    if (!m) return def.neutral;
    const sub = readMaskSubOps(m).find((s) => s.op === def.op);
    const val = sub?.params[def.paramKey];
    return typeof val === 'number' && Number.isFinite(val) ? val : def.neutral;
  }

  protected formatLocalSlider(def: LocalSliderDef, value: number): string {
    return def.format === 'ev' ? this.t.evValue(value) : this.t.signedInt(value);
  }

  protected onLocalSliderInput(def: LocalSliderDef, event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const existing = readMaskSubOps(m).find((s) => s.op === def.op)?.params ?? {};
    const base =
      def.op === 'whiteBalance'
        ? { temperature: 0, tint: 0, ...existing }
        : def.op === 'sharpen'
          ? { amount: 0, radius: 1, ...existing }
          : { ...existing };
    this.editor.updateMaskSubOp(m.id, def.op, { ...base, [def.paramKey]: raw });
  }

  protected resetLocalSlider(def: LocalSliderDef): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const existing = readMaskSubOps(m).find((s) => s.op === def.op)?.params ?? {};
    const base =
      def.op === 'whiteBalance'
        ? { temperature: 0, tint: 0, ...existing }
        : def.op === 'sharpen'
          ? { amount: 0, radius: 1, ...existing }
          : { ...existing };
    this.editor.updateMaskSubOp(m.id, def.op, { ...base, [def.paramKey]: def.neutral });
  }

  // ---- Oklab Range Gate helpers -------------------------------------------------------------

  protected rangeBandVal(
    axis: 'l' | 'a' | 'b',
    field: 'min' | 'max' | 'feather',
    fallback: number,
  ): number {
    const band = this.activeRange()[axis];
    const v = band?.[field];
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  protected onRangeInput(
    axis: 'l' | 'a' | 'b',
    field: 'min' | 'max' | 'feather',
    event: Event,
  ): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const curRange = this.activeRange();
    const prevBand: OklabRangeBand = curRange[axis] ?? { feather: DEFAULT_RANGE_FEATHER };
    let nextMin = prevBand.min ?? null;
    let nextMax = prevBand.max ?? null;
    let nextFeather = prevBand.feather ?? DEFAULT_RANGE_FEATHER;

    if (field === 'min') {
      nextMin = raw;
      if (nextMax !== null && nextMin > nextMax) nextMax = nextMin;
    } else if (field === 'max') {
      nextMax = raw;
      if (nextMin !== null && nextMax < nextMin) nextMin = nextMax;
    } else {
      nextFeather = clamp(raw, 0, 1);
    }

    const nextBand: OklabRangeBand = {
      ...(nextMin !== null ? { min: round3(nextMin) } : {}),
      ...(nextMax !== null ? { max: round3(nextMax) } : {}),
      feather: round3(nextFeather),
    };
    this.editor.updateMaskMeta(m.id, {
      range: {
        ...curRange,
        [axis]: nextBand,
      },
    });
  }

  protected clearRange(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskMeta(m.id, { range: null });
  }

  protected onBrushSizeInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setBrushRadius(raw / 1000);
  }

  protected onBrushSoftnessInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setBrushSoftness(raw / 100);
  }

  protected onAutoMaskToleranceInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setBrushAutoMaskTolerance(raw);
  }

  protected onAutoMaskStrengthInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setBrushAutoMaskStrength(raw);
  }

  protected onSkinToneInput(key: 'uniformity' | 'rednessReduce' | 'hueShift', event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const cur = this.skinToneParams();
    this.editor.updateMaskSubOp(m.id, 'skinTone', { ...cur, [key]: raw });
  }

  protected resetSkinTone(
    key: 'uniformity' | 'rednessReduce' | 'hueShift',
    fallback: number,
  ): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.skinToneParams();
    this.editor.updateMaskSubOp(m.id, 'skinTone', { ...cur, [key]: fallback });
  }

  protected toggleSkinToneProtectLips(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.skinToneParams();
    this.editor.updateMaskSubOp(m.id, 'skinTone', { ...cur, protectLips: !cur.protectLips });
  }

  protected onGlassesGlareInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    this.editor.updateMaskSubOp(m.id, 'highlights', { value: clamp(Math.round(raw), -100, 0) });
  }

  protected resetGlassesGlare(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskSubOp(m.id, 'highlights', { value: -45 });
  }

  protected onGlassesTintInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    const cur = this.neutralizeParams();
    const v = clamp(Math.round(raw), 0, 100);
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, redReduce: v, yellowReduce: v });
  }

  protected resetGlassesTint(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    const cur = this.neutralizeParams();
    this.editor.updateMaskSubOp(m.id, 'neutralize', { ...cur, redReduce: 40, yellowReduce: 35 });
  }

  protected onCatchlightBoostInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    this.editor.updateMaskSubOp(m.id, 'exposure', { ev: clamp(raw, 0, 2) });
  }

  protected resetCatchlightBoost(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskSubOp(m.id, 'exposure', { ev: 0.55 });
  }

  protected onCatchlightWhitesInput(event: Event): void {
    const m = this.activeMask();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!m || !Number.isFinite(raw)) return;
    this.editor.updateMaskSubOp(m.id, 'whites', { value: clamp(Math.round(raw), 0, 100) });
  }

  protected resetCatchlightWhites(): void {
    const m = this.activeMask();
    if (!m || !this.editor.writable()) return;
    this.editor.updateMaskSubOp(m.id, 'whites', { value: 25 });
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
