import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import type { FaceContourSliderKey } from '../../core/sidecar/sidecar.models';
import { Icon } from '../../shared/icon';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore } from './editor.store';

interface ContourSliderDef {
  readonly key: FaceContourSliderKey;
  readonly labelKey:
    | 'contourJawSlim'
    | 'contourCheekWidth'
    | 'contourChinLength'
    | 'contourChinWidth'
    | 'contourForeheadHeight'
    | 'contourEyeSize'
    | 'contourEyeSpacing'
    | 'contourEyeTilt'
    | 'contourNoseWidth'
    | 'contourNoseBridge'
    | 'contourNoseLift'
    | 'contourMouthWidth'
    | 'contourLipFullness'
    | 'contourSmile';
}

interface ContourGroupDef {
  readonly id: 'shape' | 'eyes' | 'nose' | 'mouth';
  readonly headingKey:
    'contourGroupShape' | 'contourGroupEyes' | 'contourGroupNose' | 'contourGroupMouth';
  readonly sliders: readonly ContourSliderDef[];
}

const CONTOUR_GROUPS: readonly ContourGroupDef[] = [
  {
    id: 'shape',
    headingKey: 'contourGroupShape',
    sliders: [
      { key: 'jawSlim', labelKey: 'contourJawSlim' },
      { key: 'cheekWidth', labelKey: 'contourCheekWidth' },
      { key: 'chinLength', labelKey: 'contourChinLength' },
      { key: 'chinWidth', labelKey: 'contourChinWidth' },
      { key: 'foreheadHeight', labelKey: 'contourForeheadHeight' },
    ],
  },
  {
    id: 'eyes',
    headingKey: 'contourGroupEyes',
    sliders: [
      { key: 'eyeSize', labelKey: 'contourEyeSize' },
      { key: 'eyeSpacing', labelKey: 'contourEyeSpacing' },
      { key: 'eyeTilt', labelKey: 'contourEyeTilt' },
    ],
  },
  {
    id: 'nose',
    headingKey: 'contourGroupNose',
    sliders: [
      { key: 'noseWidth', labelKey: 'contourNoseWidth' },
      { key: 'noseBridge', labelKey: 'contourNoseBridge' },
      { key: 'noseLift', labelKey: 'contourNoseLift' },
    ],
  },
  {
    id: 'mouth',
    headingKey: 'contourGroupMouth',
    sliders: [
      { key: 'mouthWidth', labelKey: 'contourMouthWidth' },
      { key: 'lipFullness', labelKey: 'contourLipFullness' },
      { key: 'smile', labelKey: 'contourSmile' },
    ],
  },
];

/**
 * Semantic facial contouring panel (`A75`, Design 010 M5):
 * detects facial anchor rigs (supporting group photos) and drives compactly-supported C² warp
 * kernels via 14 semantic sliders grouped by Face Shape, Eyes, Nose and Mouth.
 */
@Component({
  selector: 'app-contour-panel',
  imports: [Icon],
  templateUrl: './contour-panel.html',
  styleUrl: './contour-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ContourPanel {
  protected readonly editor = inject(EditorStore);
  protected readonly t = EDITOR_TEXTS;
  protected readonly groups = CONTOUR_GROUPS;

  protected readonly faces = this.editor.contourFaces;
  protected readonly activeFace = this.editor.activeContourFace;

  protected readonly hasActiveEdits = computed(() => {
    const face = this.activeFace();
    if (!face?.sliders) return false;
    return Object.values(face.sliders).some(
      (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) >= 1e-4,
    );
  });

  protected sliderValue(key: FaceContourSliderKey): number {
    const v = this.activeFace()?.sliders?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  }

  protected onSliderInput(key: FaceContourSliderKey, event: Event): void {
    const face = this.activeFace();
    const raw = Number((event.target as HTMLInputElement).value);
    if (!face || !Number.isFinite(raw)) return;
    this.editor.updateContourSlider(face.id, key, raw);
  }

  protected resetSlider(key: FaceContourSliderKey): void {
    const face = this.activeFace();
    if (!face || !this.editor.writable()) return;
    this.editor.updateContourSlider(face.id, key, 0);
  }
}
