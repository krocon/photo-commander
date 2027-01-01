import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import type { EditOp } from '../../core/sidecar/sidecar.models';
import { Icon } from '../../shared/icon';
import { isKnownOp, KnownOpType } from './action-chain.logic';
import {
  DEFAULT_MONO_BLUE,
  DEFAULT_MONO_GREEN,
  DEFAULT_MONO_RED,
  isIdentityCurve,
  parseCurveChannel,
} from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore } from './editor.store';

const ADDABLE_OPS: readonly KnownOpType[] = [
  'exposure',
  'contrast',
  'whiteBalance',
  'curves',
  'highlights',
  'shadows',
  'whites',
  'blacks',
  'brightness',
  'vibrance',
  'saturation',
  'colorGrading',
  'monochrome',
  'sharpen',
];

/**
 * The Actions tab inside the right dock panel (`E29`): displays every edit step in exact execution
 * order (1..N) with toggle, keyboard & drag-and-drop reorder, mid-chain delete, "+ Add step" and
 * "Reset all". Unknown future ops are shown neutrally and preserved untouched (`A50`).
 */
@Component({
  selector: 'app-action-chain',
  imports: [Icon],
  templateUrl: './action-chain.html',
  styleUrl: './action-chain.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ActionChain {
  protected readonly editor = inject(EditorStore);
  protected readonly t = EDITOR_TEXTS;
  protected readonly addable = ADDABLE_OPS;
  protected readonly addMenuOpen = signal(false);
  protected readonly draggingId = signal<string | null>(null);
  protected readonly dropIndex = signal<number | null>(null);

  protected opTitle(op: EditOp): string {
    if (op.op === 'masked' && op.label?.trim()) return op.label;
    return isKnownOp(op.op) ? this.t.opNames[op.op] : this.t.unknownOp;
  }

  protected opSummary(op: EditOp): string {
    if (!isKnownOp(op.op)) return op.op;
    const p = op.params;
    const num = (k: string, d = 0) => (typeof p[k] === 'number' ? p[k] : d);
    switch (op.op) {
      case 'exposure':
        return this.t.evValue(num('ev'));
      case 'brightness':
      case 'contrast':
      case 'highlights':
      case 'shadows':
      case 'whites':
      case 'blacks':
      case 'saturation':
      case 'vibrance':
        return this.t.signedInt(num('value'));
      case 'whiteBalance':
        return this.t.wbSummary(num('temperature'), num('tint'));
      case 'monochrome':
        return this.t.bwSummary(
          num('red', DEFAULT_MONO_RED),
          num('green', DEFAULT_MONO_GREEN),
          num('blue', DEFAULT_MONO_BLUE),
        );
      case 'rotate':
        return this.t.rotateDeg(num('degrees'));
      case 'flip': {
        const h = Boolean(p['horizontal']);
        const v = Boolean(p['vertical']);
        if (h && v) return this.t.flipBoth;
        return h ? this.t.flipH : this.t.flipV;
      }
      case 'crop': {
        const parts: string[] = [];
        const aspect = typeof p['aspect'] === 'string' && p['aspect'] !== 'free' ? p['aspect'] : '';
        if (aspect) parts.push(aspect);
        const angle = num('angle');
        if (Math.abs(angle) > 0.05) parts.push(this.t.degValue(angle));
        if (parts.length === 0) {
          parts.push(`${Math.round(num('width', 1) * 100)}×${Math.round(num('height', 1) * 100)}%`);
        }
        return parts.join(' · ');
      }
      case 'curves': {
        const channels: string[] = [];
        const check = (key: string, label: string) => {
          const pts = parseCurveChannel(p[key]);
          if (pts && !isIdentityCurve(pts)) {
            channels.push(`${label} (${this.t.pointsCount(pts.length)})`);
          }
        };
        check('master', this.t.channelMaster);
        check('red', this.t.channelRed);
        check('green', this.t.channelGreen);
        check('blue', this.t.channelBlue);
        return channels.length ? channels.join(', ') : this.t.channelMaster;
      }
      case 'sharpen':
        return this.t.sharpenSummary(num('amount'), num('radius', 1));
      case 'neutralize':
        return `${this.t.percentInt(num('yellowReduce'))} · ${this.t.signedInt(num('lift'))}`;
      case 'colorGrading': {
        const zSat = (k: string) => {
          const z = p[k] as { sat?: number } | undefined;
          return typeof z?.sat === 'number' ? Math.round(z.sat) : 0;
        };
        return `${zSat('shadows')} / ${zSat('midtones')} / ${zSat('highlights')}`;
      }
      case 'spotHeal': {
        const spots = p['spots'];
        const count = Array.isArray(spots) ? spots.length : 0;
        return this.t.spotCount(count);
      }
      case 'lineHeal': {
        const strokes = p['strokes'];
        const count = Array.isArray(strokes) ? strokes.length : 0;
        return this.t.lineCount(count);
      }
      case 'skinSmooth':
        return `${this.t.percentInt(num('smoothness'))} · ${this.t.percentInt(num('texturePreserve', 65))}`;
      case 'skinTone':
        return `${this.t.percentInt(num('uniformity'))} · ${this.t.percentInt(num('rednessReduce'))}`;
      case 'wrinkleReduce':
        return `${this.t.percentInt(num('strength'))} · ${this.t.percentInt(num('depthProtect', 65))}`;
      case 'faceContour': {
        const faces = p['faces'];
        const count = Array.isArray(faces) ? faces.length : 0;
        return this.t.contourFaceCount(count);
      }
      case 'portraitBokeh':
        return `${this.t.percentInt(num('blur'))} · ${this.t.evValue(num('bgExposure'))}`;
      case 'masked': {
        const shapes = (p['mask'] as { shapes?: unknown[] } | undefined)?.shapes;
        const count = Array.isArray(shapes) ? shapes.length : 0;
        return this.t.maskShapesCount(count);
      }
    }
  }

  protected select(op: EditOp): void {
    this.editor.selectOp(op.id);
  }

  protected editSelected(op: EditOp): void {
    this.editor.selectOp(op.id);
    if (op.op === 'crop') {
      this.editor.openCrop();
    } else if (op.op === 'spotHeal') {
      this.editor.openSpotHeal();
    } else if (op.op === 'lineHeal') {
      this.editor.openLineHeal();
    } else if (op.op === 'faceContour') {
      this.editor.openContourSection();
    } else if (op.op === 'masked') {
      this.editor.openMasksSection(op.id);
    } else if (op.op === 'colorGrading') {
      this.editor.openColorGradingSection();
    } else if (op.op === 'portraitBokeh') {
      this.editor.openPortraitSection();
    } else if (isKnownOp(op.op)) {
      this.editor.setDockTab('edit');
    }
  }

  protected add(opType: KnownOpType): void {
    this.addMenuOpen.set(false);
    this.editor.addStep(opType);
    this.editor.setDockTab('edit');
  }

  protected onDragStart(event: DragEvent, id: string): void {
    if (!this.editor.writable()) {
      event.preventDefault();
      return;
    }
    this.draggingId.set(id);
    event.dataTransfer?.setData('text/plain', id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  }

  protected onDragOver(event: DragEvent, index: number): void {
    if (!this.draggingId()) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    this.dropIndex.set(index);
  }

  protected onDrop(event: DragEvent, index: number): void {
    event.preventDefault();
    const id = this.draggingId();
    this.draggingId.set(null);
    this.dropIndex.set(null);
    if (id) this.editor.moveStep(id, index);
  }

  protected onDragEnd(): void {
    this.draggingId.set(null);
    this.dropIndex.set(null);
  }
}
