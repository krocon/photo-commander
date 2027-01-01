import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import type { ColorGradeZone } from '../../core/sidecar/sidecar.models';
import { Icon } from '../../shared/icon';
import { KnownOpType } from './action-chain.logic';
import { ColorWheel } from './color-wheel';
import { ContourPanel } from './contour-panel';
import { CurvesEditor } from './curves-editor';
import {
  DEFAULT_COLOR_GRADING_BLENDING,
  DEFAULT_MONO_BLUE,
  DEFAULT_MONO_GREEN,
  DEFAULT_MONO_RED,
} from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore, EditSubTab } from './editor.store';
import { MaskPanel } from './mask-panel';
import { PortraitPanel } from './portrait-panel';

const SUB_TABS: readonly {
  readonly id: EditSubTab;
  readonly labelKey: 'subTabBasic' | 'subTabPortrait' | 'subTabRetouch' | 'subTabMasks';
}[] = [
  { id: 'basic', labelKey: 'subTabBasic' },
  { id: 'portrait', labelKey: 'subTabPortrait' },
  { id: 'retouch', labelKey: 'subTabRetouch' },
  { id: 'masks', labelKey: 'subTabMasks' },
];

const LIGHT_OPS = new Set([
  'exposure',
  'brightness',
  'contrast',
  'highlights',
  'shadows',
  'whites',
  'blacks',
]);
const COLOR_OPS = new Set(['whiteBalance', 'vibrance', 'saturation', 'monochrome']);
const GEOMETRY_OPS = new Set(['rotate', 'flip', 'crop']);
const PORTRAIT_MASK_ROLES = new Set(['teeth', 'eyes']);
const PORTRAIT_RETOUCH_ROLES = new Set([
  'skin',
  'underEyes',
  'wrinkles',
  'iris',
  'lips',
  'dodge',
  'burn',
  'glasses',
  'catchlight',
]);

interface SliderDef {
  readonly op: KnownOpType;
  readonly paramKey: string;
  readonly labelKey:
    | 'exposure'
    | 'brightness'
    | 'contrast'
    | 'highlights'
    | 'shadows'
    | 'whites'
    | 'blacks'
    | 'temperature'
    | 'tint'
    | 'vibrance'
    | 'saturation'
    | 'sharpenAmount'
    | 'sharpenRadius';
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly neutral: number;
  readonly format: 'ev' | 'int' | 'px';
}

const LIGHT_SLIDERS: readonly SliderDef[] = [
  {
    op: 'exposure',
    paramKey: 'ev',
    labelKey: 'exposure',
    min: -5,
    max: 5,
    step: 0.05,
    neutral: 0,
    format: 'ev',
  },
  {
    op: 'brightness',
    paramKey: 'value',
    labelKey: 'brightness',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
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
    op: 'whites',
    paramKey: 'value',
    labelKey: 'whites',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
  {
    op: 'blacks',
    paramKey: 'value',
    labelKey: 'blacks',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
];

const COLOR_SLIDERS: readonly SliderDef[] = [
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
    op: 'whiteBalance',
    paramKey: 'tint',
    labelKey: 'tint',
    min: -100,
    max: 100,
    step: 1,
    neutral: 0,
    format: 'int',
  },
  {
    op: 'vibrance',
    paramKey: 'value',
    labelKey: 'vibrance',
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
];

const SHARPEN_SLIDERS: readonly SliderDef[] = [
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
  {
    op: 'sharpen',
    paramKey: 'radius',
    labelKey: 'sharpenRadius',
    min: 0.5,
    max: 3,
    step: 0.1,
    neutral: 1,
    format: 'px',
  },
];

/**
 * The Edit tab inside the right dock panel (`E28`): grouped collapsible controls for Light,
 * Color (+ Monochrome B&W mixer), Tone Curve, Geometry and Details.
 */
@Component({
  selector: 'app-editor-panel',
  imports: [ColorWheel, ContourPanel, CurvesEditor, Icon, MaskPanel, PortraitPanel],
  templateUrl: './editor-panel.html',
  styleUrl: './editor-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EditorPanel {
  protected readonly editor = inject(EditorStore);
  protected readonly actions = inject(ActionService);
  protected readonly t = EDITOR_TEXTS;
  protected readonly lightSliders = LIGHT_SLIDERS;
  protected readonly colorSliders = COLOR_SLIDERS;
  protected readonly sharpenSliders = SHARPEN_SLIDERS;
  protected readonly subTabs = SUB_TABS;

  // Start with only Light expanded so basic controls fit without scrolling.
  protected readonly openLight = signal(true);
  protected readonly openColor = signal(false);
  protected readonly openCurves = signal(false);
  protected readonly openGeometry = signal(false);
  protected readonly openDetails = signal(false);

  protected readonly hasLight = computed(() =>
    this.editor.ops().some((o) => o.enabled && LIGHT_OPS.has(o.op)),
  );
  protected readonly hasColor = computed(() =>
    this.editor.ops().some((o) => o.enabled && COLOR_OPS.has(o.op)),
  );
  protected readonly hasColorGrading = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'colorGrading'),
  );
  protected readonly hasCurves = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'curves'),
  );
  protected readonly hasGeometry = computed(() =>
    this.editor.ops().some((o) => o.enabled && GEOMETRY_OPS.has(o.op)),
  );
  protected readonly hasDetails = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'sharpen'),
  );
  protected readonly hasPortrait = computed(() =>
    this.editor.ops().some((o) => {
      if (!o.enabled) return false;
      if (o.op === 'skinSmooth' || o.op === 'skinTone' || o.op === 'wrinkleReduce') return true;
      if (o.op !== 'masked') return false;
      const role = typeof o.params['role'] === 'string' ? o.params['role'] : '';
      const retouch = typeof o.params['retouchRole'] === 'string' ? o.params['retouchRole'] : '';
      return PORTRAIT_MASK_ROLES.has(role) || PORTRAIT_RETOUCH_ROLES.has(retouch);
    }),
  );
  protected readonly hasBokeh = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'portraitBokeh'),
  );
  protected readonly hasContour = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'faceContour'),
  );
  protected readonly hasSpotHeal = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'spotHeal'),
  );
  protected readonly hasLineHeal = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'lineHeal'),
  );
  protected readonly hasMasks = computed(() =>
    this.editor.ops().some((o) => o.enabled && o.op === 'masked'),
  );

  protected readonly subTabActive = computed<Record<EditSubTab, boolean>>(() => ({
    basic:
      this.hasLight() ||
      this.hasColor() ||
      this.hasColorGrading() ||
      this.hasCurves() ||
      this.hasGeometry() ||
      this.hasDetails(),
    portrait: this.hasPortrait() || this.hasBokeh() || this.hasContour(),
    retouch: this.hasSpotHeal() || this.hasLineHeal(),
    masks: this.hasMasks(),
  }));

  protected selectSubTab(tab: EditSubTab): void {
    this.editor.setEditSubTab(tab);
  }

  protected onSubTabKey(e: KeyboardEvent, index: number): void {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const last = this.subTabs.length - 1;
    const next = {
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      Home: 0,
      End: last,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const target = this.subTabs[next];
    this.editor.setEditSubTab(target.id);
    const parent = (e.currentTarget as HTMLElement).parentElement;
    parent?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  protected toggleBasicSection(
    section: 'light' | 'color' | 'grading' | 'curves' | 'geometry' | 'details',
  ): void {
    const solo = this.editor.soloSections();
    const signals = {
      light: this.openLight,
      color: this.openColor,
      grading: this.editor.colorGradingSectionOpen,
      curves: this.openCurves,
      geometry: this.openGeometry,
      details: this.openDetails,
    } as const;
    const nextOpen = !signals[section]();
    if (solo && nextOpen) {
      for (const [k, sig] of Object.entries(signals)) {
        sig.set(k === section);
      }
    } else {
      signals[section].set(nextOpen);
    }
  }

  protected togglePortraitSection(section: 'portrait' | 'bokeh' | 'contour'): void {
    const solo = this.editor.soloSections();
    const signals = {
      portrait: this.editor.portraitSectionOpen,
      bokeh: this.editor.bokehSectionOpen,
      contour: this.editor.contourSectionOpen,
    } as const;
    const nextOpen = !signals[section]();
    if (solo && nextOpen) {
      for (const [k, sig] of Object.entries(signals)) {
        sig.set(k === section);
      }
    } else {
      signals[section].set(nextOpen);
    }
  }

  protected toggleRetouchSection(section: 'spot' | 'line'): void {
    const solo = this.editor.soloSections();
    const signals = {
      spot: this.editor.spotSectionOpen,
      line: this.editor.lineHealSectionOpen,
    } as const;
    const nextOpen = !signals[section]();
    if (solo && nextOpen) {
      for (const [k, sig] of Object.entries(signals)) {
        sig.set(k === section);
      }
    } else {
      signals[section].set(nextOpen);
    }
  }

  private releaseTogglesOriginalOff = false;

  protected startOriginalHold(e: PointerEvent): void {
    if (e.button !== 0) return;
    if (this.editor.compareMode() === 'original') {
      this.releaseTogglesOriginalOff = true;
      return;
    }
    this.releaseTogglesOriginalOff = false;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.editor.setPeekOriginal(true);
  }

  protected endOriginalHold(e: PointerEvent): void {
    if (this.releaseTogglesOriginalOff) {
      this.releaseTogglesOriginalOff = false;
      this.editor.toggleCompare();
      return;
    }
    if ((e.currentTarget as HTMLElement).hasPointerCapture?.(e.pointerId)) {
      (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    }
    this.editor.setPeekOriginal(false);
  }

  protected cancelOriginalHold(): void {
    this.releaseTogglesOriginalOff = false;
    this.editor.setPeekOriginal(false);
  }

  protected onOriginalKeyDown(e: KeyboardEvent): void {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (e.repeat) return;
    if (this.editor.compareMode() === 'original') {
      this.releaseTogglesOriginalOff = true;
      return;
    }
    this.releaseTogglesOriginalOff = false;
    this.editor.setPeekOriginal(true);
  }

  protected onOriginalKeyUp(e: KeyboardEvent): void {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (this.releaseTogglesOriginalOff) {
      this.releaseTogglesOriginalOff = false;
      this.editor.toggleCompare();
      return;
    }
    this.editor.setPeekOriginal(false);
  }

  protected readonly monochromeActive = computed(() =>
    this.editor.ops().some((o) => o.op === 'monochrome' && o.enabled),
  );

  protected readonly monoParams = computed(() => {
    const p = this.editor.sliderParams('monochrome');
    return {
      red: typeof p['red'] === 'number' ? p['red'] : DEFAULT_MONO_RED,
      green: typeof p['green'] === 'number' ? p['green'] : DEFAULT_MONO_GREEN,
      blue: typeof p['blue'] === 'number' ? p['blue'] : DEFAULT_MONO_BLUE,
    };
  });

  protected readonly curveParams = computed(() => this.editor.sliderParams('curves'));

  protected readonly colorGradingParams = computed(() => {
    const p = this.editor.sliderParams('colorGrading');
    const readZone = (raw: unknown): ColorGradeZone => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { hue: 0, sat: 0, lum: 0 };
      }
      const o = raw as Record<string, unknown>;
      return {
        hue: typeof o['hue'] === 'number' && Number.isFinite(o['hue']) ? o['hue'] : 0,
        sat: typeof o['sat'] === 'number' && Number.isFinite(o['sat']) ? o['sat'] : 0,
        lum: typeof o['lum'] === 'number' && Number.isFinite(o['lum']) ? o['lum'] : 0,
      };
    };
    return {
      shadows: readZone(p['shadows']),
      midtones: readZone(p['midtones']),
      highlights: readZone(p['highlights']),
      balance: typeof p['balance'] === 'number' && Number.isFinite(p['balance']) ? p['balance'] : 0,
      blending:
        typeof p['blending'] === 'number' && Number.isFinite(p['blending'])
          ? p['blending']
          : DEFAULT_COLOR_GRADING_BLENDING,
    };
  });

  protected onColorGradeZoneChange(
    zone: 'shadows' | 'midtones' | 'highlights',
    value: ColorGradeZone,
  ): void {
    const cur = this.colorGradingParams();
    this.editor.updateSlider('colorGrading', { ...cur, [zone]: value });
  }

  protected onColorGradeScalarInput(key: 'balance' | 'blending', event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    const cur = this.colorGradingParams();
    this.editor.updateSlider('colorGrading', { ...cur, [key]: raw });
  }

  protected resetColorGradeScalar(key: 'balance' | 'blending'): void {
    if (!this.editor.writable()) return;
    const cur = this.colorGradingParams();
    this.editor.updateSlider('colorGrading', {
      ...cur,
      [key]: key === 'balance' ? 0 : DEFAULT_COLOR_GRADING_BLENDING,
    });
  }

  protected sliderValue(def: SliderDef): number {
    const params = this.editor.sliderParams(def.op);
    const val = params[def.paramKey];
    return typeof val === 'number' ? val : def.neutral;
  }

  protected formatSlider(def: SliderDef, value: number): string {
    switch (def.format) {
      case 'ev':
        return this.t.evValue(value);
      case 'px':
        return this.t.radiusPx(value);
      case 'int':
        return this.t.signedInt(value);
    }
  }

  protected onSliderInput(def: SliderDef, event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    const current = { ...this.editor.sliderParams(def.op), [def.paramKey]: raw };
    this.editor.updateSlider(def.op, current);
  }

  protected resetSlider(def: SliderDef): void {
    if (!this.editor.writable()) return;
    const current = { ...this.editor.sliderParams(def.op), [def.paramKey]: def.neutral };
    this.editor.updateSlider(def.op, current);
  }

  protected onMonoInput(channel: 'red' | 'green' | 'blue', event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    const cur = this.monoParams();
    this.editor.updateSlider('monochrome', { ...cur, [channel]: raw / 100 });
  }

  protected resetMono(channel: 'red' | 'green' | 'blue'): void {
    if (!this.editor.writable()) return;
    const defaults = {
      red: DEFAULT_MONO_RED,
      green: DEFAULT_MONO_GREEN,
      blue: DEFAULT_MONO_BLUE,
    };
    const cur = this.monoParams();
    this.editor.updateSlider('monochrome', { ...cur, [channel]: defaults[channel] });
  }

  protected readonly spotSizeUnits = computed(() => Math.round(this.editor.spotRadius() * 1000));
  protected readonly spotFeatherPct = computed(() => Math.round(this.editor.spotFeather() * 100));
  protected readonly lineWidthUnits = computed(() => Math.round(this.editor.lineWidth() * 1000));
  protected readonly lineFeatherPct = computed(() => Math.round(this.editor.lineFeather() * 100));
  protected readonly bokehFeatherPct = computed(() =>
    Math.round(this.editor.bokehParams().edgeFeather * 100),
  );

  protected onSpotSizeInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setSpotRadius(raw / 1000);
  }

  protected onSpotFeatherInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setSpotFeather(raw / 100);
  }

  protected onSpotOpacityInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setSpotOpacity(raw);
  }

  protected onLineWidthInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setLineWidth(raw / 1000);
  }

  protected onLineFeatherInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setLineFeather(raw / 100);
  }

  protected onLineOpacityInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setLineOpacity(raw);
  }

  protected onCurvesChange(params: Record<string, unknown>): void {
    this.editor.updateSlider('curves', params);
  }

  protected onBokehSlider(
    key: 'blur' | 'radius' | 'bgExposure' | 'bgSaturation' | 'edgeFeather',
    event: Event,
  ): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    this.editor.updatePortraitBokeh({ [key]: key === 'edgeFeather' ? raw / 100 : raw });
  }
}
