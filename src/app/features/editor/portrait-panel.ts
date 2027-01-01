import {
  ChangeDetectionStrategy,
  Component,
  effect,
  ElementRef,
  inject,
  viewChild,
} from '@angular/core';
import type { HeadshotPreset, MaskTarget, PortraitStyle } from '../../core/sidecar/sidecar.models';
import { Icon } from '../../shared/icon';
import { ViewerStore } from '../viewer/viewer.store';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore } from './editor.store';

interface ProStageDef {
  readonly key: string;
  readonly target: MaskTarget;
  readonly labelKey:
    | 'portraitStageBlemishes'
    | 'portraitStageSkin'
    | 'portraitStageSkinTone'
    | 'portraitStageUnderEyes'
    | 'portraitStageWrinkles'
    | 'portraitStageEyes'
    | 'portraitStageGlasses'
    | 'portraitStageCatchlight'
    | 'portraitStageTeeth'
    | 'portraitStageLips'
    | 'portraitStageDodgeBurn'
    | 'portraitStageContour';
}

const PRO_STAGES: readonly ProStageDef[] = [
  { key: 'blemishes', target: 'blemishes', labelKey: 'portraitStageBlemishes' },
  { key: 'skin', target: 'skin', labelKey: 'portraitStageSkin' },
  { key: 'skinTone', target: 'skinTone', labelKey: 'portraitStageSkinTone' },
  { key: 'underEyes', target: 'underEyes', labelKey: 'portraitStageUnderEyes' },
  { key: 'wrinkles', target: 'wrinkles', labelKey: 'portraitStageWrinkles' },
  { key: 'eyes', target: 'eyes', labelKey: 'portraitStageEyes' },
  { key: 'glasses', target: 'glasses', labelKey: 'portraitStageGlasses' },
  { key: 'catchlight', target: 'catchlight', labelKey: 'portraitStageCatchlight' },
  { key: 'teeth', target: 'teeth', labelKey: 'portraitStageTeeth' },
  { key: 'lips', target: 'lips', labelKey: 'portraitStageLips' },
  { key: 'dodgeBurn', target: 'dodgeBurn', labelKey: 'portraitStageDodgeBurn' },
  { key: 'contour', target: 'faceContour', labelKey: 'portraitStageContour' },
];

const STYLES: readonly PortraitStyle[] = ['natural', 'studio', 'editorial'];
const HEADSHOT_PRESETS: readonly HeadshotPreset[] = [
  'square1x1',
  'portrait4x5',
  'classic2x3',
  'passport',
];

/**
 * Dedicated Portrait Studio panel (`Shift+p`, `E45`, `A78`, Design 010 M6):
 * - **Quick mode**: 1-click optimization, master intensity slider (0–100 %), quick toggles,
 *   group-photo person filter, and 1-click 100 % face zoom.
 * - **Pro mode**: 6-stage beauty workflow (incl. 3D Dodge & Burn, Lips & Contours),
 *   style presets (`Natural`, `Studio`, `Editorial`), 1-click retouch variant creation,
 *   and coordinate-free Smart Portrait Batch application.
 */
@Component({
  selector: 'app-portrait-panel',
  imports: [Icon],
  templateUrl: './portrait-panel.html',
  styleUrl: './portrait-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PortraitPanel {
  protected readonly editor = inject(EditorStore);
  protected readonly viewer = inject(ViewerStore);
  protected readonly t = EDITOR_TEXTS;
  protected readonly proStages = PRO_STAGES;
  protected readonly styles = STYLES;
  protected readonly headshotPresets = HEADSHOT_PRESETS;

  private readonly primaryBtn = viewChild<ElementRef<HTMLButtonElement>>('primaryBtn');

  constructor() {
    effect(() => {
      const tick = this.editor.portraitSectionFocusTick();
      if (tick > 0) {
        queueMicrotask(() => this.primaryBtn()?.nativeElement.focus());
      }
    });
  }

  protected onIntensityInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.portraitIntensity.set(Math.max(0, Math.min(100, raw)));
  }

  protected resetIntensity(): void {
    this.editor.portraitIntensity.set(60);
  }

  protected isFaceSelected(idx: number): boolean {
    const sel = this.editor.portraitSelectedFaces();
    return sel.length === 0 || sel.includes(idx);
  }

  protected onEyeLineInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.setHeadshotEyeLine(raw / 100);
  }

  protected onSeriesStrengthInput(event: Event): void {
    const raw = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(raw)) this.editor.seriesStrength.set(Math.max(0, Math.min(100, raw)));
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
