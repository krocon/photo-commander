import type { EditOp, EditOpTemplate } from '../../core/sidecar/sidecar.models';
import { isKnownOp } from '../editor/action-chain.logic';
import {
  DEFAULT_MONO_BLUE,
  DEFAULT_MONO_GREEN,
  DEFAULT_MONO_RED,
  isIdentityCurve,
  parseCurveChannel,
} from '../editor/edit-math';
import { EDITOR_TEXTS } from '../editor/editor-texts';

/** Image-coordinate ops are excluded by default when pasting edits onto other photos (`E32`, `E40`). */
const GEOMETRY_OPS = new Set<string>([
  'crop',
  'rotate',
  'flip',
  'masked',
  'spotHeal',
  'lineHeal',
  'faceContour',
  'portraitBokeh',
]);

export function isGeometryOp(op: string): boolean {
  return GEOMETRY_OPS.has(op);
}

/** Localized display name of an edit op, falling back to `EDITOR_TEXTS.unknownOp`. */
export function opDisplayName(op: string): string {
  return isKnownOp(op) ? EDITOR_TEXTS.opNames[op] : EDITOR_TEXTS.unknownOp;
}

/** Compact localized parameter summary for an edit op template. */
export function opDisplaySummary(op: Pick<EditOpTemplate, 'op' | 'params'>): string {
  if (!isKnownOp(op.op)) return op.op;
  const p = op.params;
  const num = (k: string, d = 0) => (typeof p[k] === 'number' ? p[k] : d);
  switch (op.op) {
    case 'exposure':
      return EDITOR_TEXTS.evValue(num('ev'));
    case 'brightness':
    case 'contrast':
    case 'highlights':
    case 'shadows':
    case 'whites':
    case 'blacks':
    case 'saturation':
    case 'vibrance':
      return EDITOR_TEXTS.signedInt(num('value'));
    case 'whiteBalance':
      return EDITOR_TEXTS.wbSummary(num('temperature'), num('tint'));
    case 'monochrome':
      return EDITOR_TEXTS.bwSummary(
        num('red', DEFAULT_MONO_RED),
        num('green', DEFAULT_MONO_GREEN),
        num('blue', DEFAULT_MONO_BLUE),
      );
    case 'rotate':
      return EDITOR_TEXTS.rotateDeg(num('degrees'));
    case 'flip': {
      const h = Boolean(p['horizontal']);
      const v = Boolean(p['vertical']);
      if (h && v) return EDITOR_TEXTS.flipBoth;
      return h ? EDITOR_TEXTS.flipH : EDITOR_TEXTS.flipV;
    }
    case 'crop': {
      const parts: string[] = [];
      const aspect = typeof p['aspect'] === 'string' && p['aspect'] !== 'free' ? p['aspect'] : '';
      if (aspect) parts.push(aspect);
      const angle = num('angle');
      if (Math.abs(angle) > 0.05) parts.push(EDITOR_TEXTS.degValue(angle));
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
          channels.push(`${label} (${EDITOR_TEXTS.pointsCount(pts.length)})`);
        }
      };
      check('master', EDITOR_TEXTS.channelMaster);
      check('red', EDITOR_TEXTS.channelRed);
      check('green', EDITOR_TEXTS.channelGreen);
      check('blue', EDITOR_TEXTS.channelBlue);
      return channels.length ? channels.join(', ') : EDITOR_TEXTS.channelMaster;
    }
    case 'sharpen':
      return EDITOR_TEXTS.sharpenSummary(num('amount'), num('radius', 1));
    case 'neutralize':
      return `${EDITOR_TEXTS.percentInt(num('yellowReduce'))} · ${EDITOR_TEXTS.signedInt(num('lift'))}`;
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
      return EDITOR_TEXTS.spotCount(count);
    }
    case 'lineHeal': {
      const strokes = p['strokes'];
      const count = Array.isArray(strokes) ? strokes.length : 0;
      return EDITOR_TEXTS.lineCount(count);
    }
    case 'skinSmooth':
      return `${EDITOR_TEXTS.percentInt(num('smoothness'))} · ${EDITOR_TEXTS.percentInt(num('texturePreserve', 65))}`;
    case 'skinTone':
      return `${EDITOR_TEXTS.percentInt(num('uniformity'))} · ${EDITOR_TEXTS.percentInt(num('rednessReduce'))}`;
    case 'wrinkleReduce':
      return `${EDITOR_TEXTS.percentInt(num('strength'))} · ${EDITOR_TEXTS.percentInt(num('depthProtect', 65))}`;
    case 'faceContour': {
      const faces = p['faces'];
      const count = Array.isArray(faces) ? faces.length : 0;
      return EDITOR_TEXTS.contourFaceCount(count);
    }
    case 'portraitBokeh':
      return `${EDITOR_TEXTS.percentInt(num('blur'))} · ${EDITOR_TEXTS.evValue(num('bgExposure'))}`;
    case 'masked': {
      const shapes = (p['mask'] as { shapes?: unknown[] } | undefined)?.shapes;
      const count = Array.isArray(shapes) ? shapes.length : 0;
      return EDITOR_TEXTS.maskShapesCount(count);
    }
  }
}

/** Converts active known sidecar ops into photo-independent preset/batch templates. */
export function opsToTemplates(ops: readonly EditOp[]): EditOpTemplate[] {
  return ops
    .filter((o) => o.enabled && isKnownOp(o.op))
    .map((o) => ({
      op: o.op,
      enabled: true,
      ...(o.label ? { label: o.label } : {}),
      params: structuredClone(o.params),
    }));
}
