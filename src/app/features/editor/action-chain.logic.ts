/**
 * Pure, immutable action-chain operations and undo/redo history (`A52`, `E29`).
 *
 * Every mutation returns a new `EditOp[]` array without touching previous snapshots.
 * Deleting, disabling, editing or moving any op (start, middle, end) always leaves a valid chain,
 * and unknown future ops (`!isKnownOp`) are preserved untouched.
 */
import type {
  EditOp,
  FaceContourFace,
  LineHealStroke,
  MaskDefinition,
  MaskRetouchRole,
  MaskRole,
  MaskShape,
  OklabRange,
  SpotHealEntry,
} from '../../core/sidecar/sidecar.models';
import {
  DEFAULT_BOKEH_EDGE_FEATHER,
  DEFAULT_BOKEH_RADIUS,
  DEFAULT_COLOR_GRADING_BLENDING,
  DEFAULT_MONO_BLUE,
  DEFAULT_MONO_GREEN,
  DEFAULT_MONO_RED,
  DEFAULT_NEUTRALIZE_WARMTH_PRESERVE,
  DEFAULT_SKIN_EDGE_PROTECT,
  DEFAULT_SKIN_RADIUS,
  DEFAULT_SKIN_TEXTURE_PRESERVE,
  DEFAULT_SKIN_TONE_TARGET_CHROMA,
  DEFAULT_SKIN_TONE_TARGET_HUE_RAD,
  DEFAULT_WRINKLE_COLOR_EVEN,
  DEFAULT_WRINKLE_DEPTH_PROTECT,
  DEFAULT_WRINKLE_RADIUS,
  DEFAULT_WRINKLE_TEXTURE_PRESERVE,
  isIdentityCurve,
  parseCurveChannel,
} from './edit-math';

export const KNOWN_OPS = [
  'whiteBalance',
  'exposure',
  'brightness',
  'contrast',
  'highlights',
  'shadows',
  'whites',
  'blacks',
  'curves',
  'saturation',
  'vibrance',
  'monochrome',
  'neutralize',
  'colorGrading',
  'rotate',
  'flip',
  'crop',
  'sharpen',
  'spotHeal',
  'lineHeal',
  'skinTone',
  'skinSmooth',
  'wrinkleReduce',
  'faceContour',
  'portraitBokeh',
  'masked',
] as const;

export type KnownOpType = (typeof KNOWN_OPS)[number];

const KNOWN_SET = new Set<string>(KNOWN_OPS);

/** Ops after which a slider edit should create a fresh op instead of reaching back past them. */
const BARRIER_OPS = new Set<string>(['crop', 'monochrome', 'curves', 'rotate', 'flip']);

export function isKnownOp(op: string): op is KnownOpType {
  return KNOWN_SET.has(op);
}

let idCounter = 0;

/** Generates a compact, readable, unique op ID (`op_<base36>`). */
export function nextOpId(existing: readonly EditOp[] = []): string {
  const used = new Set(existing.map((o) => o.id));
  for (let i = 0; i < 10_000; i++) {
    idCounter += 1;
    const candidate = `op_${idCounter.toString(36)}`;
    if (!used.has(candidate)) return candidate;
  }
  return `op_${Date.now().toString(36)}`;
}

/** Default neutral parameters for each known op type. */
export function defaultParams(op: KnownOpType): Record<string, unknown> {
  switch (op) {
    case 'whiteBalance':
      return { temperature: 0, tint: 0 };
    case 'exposure':
      return { ev: 0 };
    case 'brightness':
    case 'contrast':
    case 'highlights':
    case 'shadows':
    case 'whites':
    case 'blacks':
    case 'saturation':
    case 'vibrance':
      return { value: 0 };
    case 'curves':
      return {
        master: [
          [0, 0],
          [1, 1],
        ],
      };
    case 'monochrome':
      return { red: DEFAULT_MONO_RED, green: DEFAULT_MONO_GREEN, blue: DEFAULT_MONO_BLUE };
    case 'neutralize':
      return {
        yellowReduce: 0,
        redReduce: 0,
        floorB: 0,
        warmthPreserve: DEFAULT_NEUTRALIZE_WARMTH_PRESERVE,
        lift: 0,
      };
    case 'colorGrading':
      return {
        shadows: { hue: 0, sat: 0, lum: 0 },
        midtones: { hue: 0, sat: 0, lum: 0 },
        highlights: { hue: 0, sat: 0, lum: 0 },
        balance: 0,
        blending: DEFAULT_COLOR_GRADING_BLENDING,
      };
    case 'rotate':
      return { degrees: 90 };
    case 'flip':
      return { horizontal: false, vertical: false };
    case 'crop':
      return { x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: 'free' };
    case 'sharpen':
      return { amount: 0, radius: 1.0 };
    case 'spotHeal':
      return { spots: [] };
    case 'lineHeal':
      return { strokes: [] };
    case 'skinTone':
      return {
        uniformity: 0,
        rednessReduce: 0,
        targetHueRad: DEFAULT_SKIN_TONE_TARGET_HUE_RAD,
        targetChroma: DEFAULT_SKIN_TONE_TARGET_CHROMA,
        hueShift: 0,
        protectLips: true,
      };
    case 'skinSmooth':
      return {
        smoothness: 0,
        texturePreserve: DEFAULT_SKIN_TEXTURE_PRESERVE,
        colorEvenness: 0,
        shineReduce: 0,
        radius: DEFAULT_SKIN_RADIUS,
        edgeProtect: DEFAULT_SKIN_EDGE_PROTECT,
      };
    case 'wrinkleReduce':
      return {
        strength: 0,
        radius: DEFAULT_WRINKLE_RADIUS,
        depthProtect: DEFAULT_WRINKLE_DEPTH_PROTECT,
        texturePreserve: DEFAULT_WRINKLE_TEXTURE_PRESERVE,
        colorEven: DEFAULT_WRINKLE_COLOR_EVEN,
      };
    case 'faceContour':
      return { faces: [] };
    case 'portraitBokeh':
      return {
        blur: 0,
        radius: DEFAULT_BOKEH_RADIUS,
        bgExposure: 0,
        bgSaturation: 0,
        edgeFeather: DEFAULT_BOKEH_EDGE_FEATHER,
      };
    case 'masked':
      return {
        role: 'custom',
        opacity: 100,
        invert: false,
        mask: { shapes: [] },
        ops: [],
      };
  }
}

/** Returns true when the op's parameters have zero effect (so sliders remove redundant zero ops). */
export function isNeutralParams(op: string, params: Record<string, unknown>): boolean {
  const n = (k: string, d = 0) => (typeof params[k] === 'number' ? params[k] : d);
  switch (op) {
    case 'whiteBalance':
      return n('temperature') === 0 && n('tint') === 0;
    case 'exposure':
      return n('ev') === 0;
    case 'brightness':
    case 'contrast':
    case 'highlights':
    case 'shadows':
    case 'whites':
    case 'blacks':
    case 'saturation':
    case 'vibrance':
      return n('value') === 0;
    case 'curves':
      return (
        isIdentityCurve(parseCurveChannel(params['master'])) &&
        isIdentityCurve(parseCurveChannel(params['red'])) &&
        isIdentityCurve(parseCurveChannel(params['green'])) &&
        isIdentityCurve(parseCurveChannel(params['blue']))
      );
    case 'flip':
      return !params['horizontal'] && !params['vertical'];
    case 'crop':
      return (
        n('x') === 0 &&
        n('y') === 0 &&
        n('width', 1) === 1 &&
        n('height', 1) === 1 &&
        Math.abs(n('angle')) < 1e-6
      );
    case 'sharpen':
      return n('amount') === 0;
    case 'neutralize':
      return n('yellowReduce') === 0 && n('redReduce') === 0 && n('lift') === 0;
    case 'colorGrading': {
      const zoneNeutral = (raw: unknown) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return true;
        const z = raw as Record<string, unknown>;
        const sat = typeof z['sat'] === 'number' ? z['sat'] : 0;
        const lum = typeof z['lum'] === 'number' ? z['lum'] : 0;
        return sat === 0 && lum === 0;
      };
      return (
        zoneNeutral(params['shadows']) &&
        zoneNeutral(params['midtones']) &&
        zoneNeutral(params['highlights'])
      );
    }
    case 'spotHeal':
      return !Array.isArray(params['spots']) || params['spots'].length === 0;
    case 'lineHeal':
      return !Array.isArray(params['strokes']) || params['strokes'].length === 0;
    case 'skinTone':
      return n('uniformity') === 0 && n('rednessReduce') === 0;
    case 'skinSmooth':
      return n('smoothness') === 0 && n('colorEvenness') === 0 && n('shineReduce') === 0;
    case 'wrinkleReduce':
      return n('strength') === 0;
    case 'faceContour': {
      const faces = params['faces'];
      if (!Array.isArray(faces) || faces.length === 0) return true;
      return !faces.some((f) => {
        if (!f || typeof f !== 'object' || (f as { enabled?: boolean }).enabled === false) {
          return false;
        }
        const sl = (f as { sliders?: Record<string, unknown> }).sliders;
        if (!sl || typeof sl !== 'object') return false;
        return Object.values(sl).some(
          (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) >= 1e-4,
        );
      });
    }
    case 'portraitBokeh':
      return (
        n('blur') <= 0 && Math.abs(n('bgExposure')) <= 1e-4 && Math.abs(n('bgSaturation')) <= 1e-4
      );
    case 'monochrome':
    case 'rotate':
    case 'masked':
      return false;
    default:
      return false;
  }
}

/** Finds the op that a slider of `opType` currently targets (explicit selection or last reachable). */
export function findSliderTargetIndex(
  ops: readonly EditOp[],
  opType: KnownOpType,
  selectedOpId: string | null = null,
): number {
  if (selectedOpId) {
    const selIdx = ops.findIndex((o) => o.id === selectedOpId && o.op === opType);
    if (selIdx >= 0) return selIdx;
  }
  for (let i = ops.length - 1; i >= 0; i--) {
    const cur = ops[i];
    if (!cur.enabled) continue;
    if (cur.op === opType) return i;
    if (BARRIER_OPS.has(cur.op)) return -1;
  }
  return -1;
}

export interface ChainUpdateResult {
  readonly ops: EditOp[];
  readonly activeOpId: string | null;
}

/**
 * Updates the targeted op for a slider/control (`E29`):
 * - If a matching op is selected or reachable after the last non-commutative barrier, updates it.
 * - If parameters return to neutral, removes that op (no useless zero-ops in JSON!).
 * - Otherwise appends a new op at the end with a fresh ID.
 */
export function upsertFromSlider(
  ops: readonly EditOp[],
  opType: KnownOpType,
  params: Record<string, unknown>,
  selectedOpId: string | null = null,
): ChainUpdateResult {
  const idx = findSliderTargetIndex(ops, opType, selectedOpId);
  const neutral = isNeutralParams(opType, params);

  if (idx >= 0) {
    if (neutral) {
      const next = ops.filter((_, i) => i !== idx);
      return { ops: next, activeOpId: null };
    }
    const existing = ops[idx];
    const updated: EditOp = { ...existing, enabled: true, params: cloneParams(params) };
    const next = ops.map((o, i) => (i === idx ? updated : o));
    return { ops: next, activeOpId: updated.id };
  }

  if (neutral) {
    return { ops: [...ops], activeOpId: selectedOpId };
  }

  const created: EditOp = {
    id: nextOpId(ops),
    op: opType,
    enabled: true,
    params: cloneParams(params),
  };
  return { ops: [...ops, created], activeOpId: created.id };
}

/** Explicitly appends a new operation at the end of the chain (e.g. a second curve). */
export function addOp(
  ops: readonly EditOp[],
  opType: KnownOpType,
  params: Record<string, unknown> = defaultParams(opType),
): ChainUpdateResult {
  const created: EditOp = {
    id: nextOpId(ops),
    op: opType,
    enabled: true,
    params: cloneParams(params),
  };
  return { ops: [...ops, created], activeOpId: created.id };
}

/** Removes any operation by ID (start, middle or end of chain) without disturbing other ops. */
export function removeOp(ops: readonly EditOp[], id: string): EditOp[] {
  return ops.filter((o) => o.id !== id);
}

/** Toggles `enabled` on the operation with `id`. */
export function toggleOp(ops: readonly EditOp[], id: string): EditOp[] {
  return ops.map((o) => (o.id === id ? { ...o, enabled: !o.enabled } : o));
}

/** Moves the operation with `id` to `toIndex` (clamped to `[0, ops.length - 1]`). */
export function moveOp(ops: readonly EditOp[], id: string, toIndex: number): EditOp[] {
  const from = ops.findIndex((o) => o.id === id);
  if (from < 0 || ops.length <= 1) return [...ops];
  const clamped = Math.max(0, Math.min(ops.length - 1, toIndex));
  if (from === clamped) return [...ops];
  const next = [...ops];
  const [item] = next.splice(from, 1);
  next.splice(clamped, 0, item);
  return next;
}

/** Clears all known ops while preserving any unknown forward-compatibility ops (`A50`). */
export function resetAllKnown(ops: readonly EditOp[]): EditOp[] {
  return ops.filter((o) => !isKnownOp(o.op));
}

/** Returns the active params for a slider control, or its neutral default. */
export function activeSliderParams(
  ops: readonly EditOp[],
  opType: KnownOpType,
  selectedOpId: string | null = null,
): Record<string, unknown> {
  const idx = findSliderTargetIndex(ops, opType, selectedOpId);
  if (idx >= 0) return ops[idx].params;
  return defaultParams(opType);
}

/** Adds a 90° clockwise or counter-clockwise step (combining adjacent rotate ops cleanly). */
export function addRotateStep(ops: readonly EditOp[], delta: 90 | 270): ChainUpdateResult {
  const last = ops.at(-1);
  if (last && last.enabled && last.op === 'rotate') {
    const cur = typeof last.params['degrees'] === 'number' ? last.params['degrees'] : 0;
    const sum = (cur + delta) % 360;
    if (sum === 0) {
      return { ops: ops.slice(0, -1), activeOpId: null };
    }
    const updated: EditOp = { ...last, params: { degrees: sum } };
    return { ops: [...ops.slice(0, -1), updated], activeOpId: updated.id };
  }
  return addOp(ops, 'rotate', { degrees: delta });
}

/** Toggles horizontal or vertical flip (combining adjacent flip ops cleanly). */
export function toggleFlipAxis(
  ops: readonly EditOp[],
  axis: 'horizontal' | 'vertical',
): ChainUpdateResult {
  const last = ops.at(-1);
  if (last && last.enabled && last.op === 'flip') {
    const horizontal = Boolean(last.params['horizontal']) !== (axis === 'horizontal');
    const vertical = Boolean(last.params['vertical']) !== (axis === 'vertical');
    if (!horizontal && !vertical) {
      return { ops: ops.slice(0, -1), activeOpId: null };
    }
    const updated: EditOp = { ...last, params: { horizontal, vertical } };
    return { ops: [...ops.slice(0, -1), updated], activeOpId: updated.id };
  }
  return addOp(ops, 'flip', {
    horizontal: axis === 'horizontal',
    vertical: axis === 'vertical',
  });
}

/** Counts enabled known operations. */
export function activeKnownOpCount(ops: readonly EditOp[]): number {
  return ops.filter((o) => o.enabled && isKnownOp(o.op)).length;
}

export function cloneOps(ops: readonly EditOp[]): EditOp[] {
  return ops.map((o) => ({ ...o, params: cloneParams(o.params) }));
}

function cloneParams(params: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(params);
}

// ---- Undo / Redo History with Gesture Coalescing -------------------------------------------

export const MAX_HISTORY = 100;

/**
 * Per-photo undo/redo snapshot stack. Continuous slider/curve drags call `beginGesture()` on
 * pointerdown and `commitGesture()` on pointerup so the whole drag becomes ONE undo step (`E29`).
 */
export class EditHistory {
  private past: EditOp[][] = [];
  private future: EditOp[][] = [];
  private gestureBaseline: EditOp[] | null = null;

  reset(): void {
    this.past = [];
    this.future = [];
    this.gestureBaseline = null;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Captures the pre-drag snapshot so live updates during a drag don't spam the stack. */
  beginGesture(current: readonly EditOp[]): void {
    if (this.gestureBaseline === null) {
      this.gestureBaseline = cloneOps(current);
    }
  }

  /** Finalizes an active gesture, pushing one undo snapshot if `current` actually changed. */
  commitGesture(current: readonly EditOp[]): boolean {
    const base = this.gestureBaseline;
    this.gestureBaseline = null;
    if (!base) return false;
    if (opsEqual(base, current)) return false;
    this.pushSnapshot(base);
    return true;
  }

  get inGesture(): boolean {
    return this.gestureBaseline !== null;
  }

  /** Records a discrete change (e.g. clicking delete, toggle, reorder, add, reset). */
  record(before: readonly EditOp[], after: readonly EditOp[]): void {
    if (this.gestureBaseline !== null) return;
    if (opsEqual(before, after)) return;
    this.pushSnapshot(cloneOps(before));
  }

  undo(current: readonly EditOp[]): EditOp[] | null {
    this.gestureBaseline = null;
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(cloneOps(current));
    return cloneOps(prev);
  }

  redo(current: readonly EditOp[]): EditOp[] | null {
    this.gestureBaseline = null;
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(cloneOps(current));
    return cloneOps(next);
  }

  private pushSnapshot(snapshot: EditOp[]): void {
    this.past.push(snapshot);
    if (this.past.length > MAX_HISTORY) {
      this.past.shift();
    }
    this.future = [];
  }
}

export function opsEqual(a: readonly EditOp[], b: readonly EditOp[]): boolean {
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- Mask op immutable helpers (A63, E35–E39) ----------------------------------------------

let shapeIdCounter = 0;

/** Generates a unique shape ID (`sh_<base36>`) inside a mask's `shapes` array. */
export function nextMaskShapeId(existing: readonly MaskShape[] = []): string {
  const used = new Set(existing.map((s) => s.id));
  for (let i = 0; i < 10_000; i++) {
    shapeIdCounter += 1;
    const candidate = `sh_${shapeIdCounter.toString(36)}`;
    if (!used.has(candidate)) return candidate;
  }
  return `sh_${Date.now().toString(36)}`;
}

export interface CreateMaskedOptions {
  readonly role?: MaskRole;
  readonly retouchRole?: MaskRetouchRole;
  readonly label?: string;
  readonly opacity?: number;
  readonly invert?: boolean;
  readonly shapes?: readonly MaskShape[];
  readonly range?: OklabRange | null;
  readonly ops?: readonly EditOp[];
}

export function createMaskedOp(
  existing: readonly EditOp[],
  options: CreateMaskedOptions,
): ChainUpdateResult {
  const mask: MaskDefinition = {
    shapes: structuredClone(options.shapes ?? []),
    ...(options.range ? { range: structuredClone(options.range) } : {}),
  };
  const created: EditOp = {
    id: nextOpId(existing),
    op: 'masked',
    enabled: true,
    ...(options.label ? { label: options.label } : {}),
    params: {
      ...(options.role ? { role: options.role } : {}),
      ...(options.retouchRole ? { retouchRole: options.retouchRole } : {}),
      opacity: options.opacity ?? 100,
      invert: options.invert ?? false,
      mask,
      ops: cloneOps(options.ops ?? []),
    },
  };
  return { ops: [...existing, created], activeOpId: created.id };
}

export function readMaskShapes(op: EditOp): readonly MaskShape[] {
  const mask = op.params['mask'] as { shapes?: MaskShape[] } | undefined;
  return Array.isArray(mask?.shapes) ? mask.shapes : [];
}

export function readMaskRange(op: EditOp): OklabRange | null {
  const mask = op.params['mask'] as { range?: OklabRange | null } | undefined;
  return mask?.range && typeof mask.range === 'object' ? mask.range : null;
}

export function readMaskSubOps(op: EditOp): readonly EditOp[] {
  const subs = op.params['ops'];
  return Array.isArray(subs) ? (subs as EditOp[]) : [];
}

export function updateMaskedOp(
  ops: readonly EditOp[],
  opId: string,
  updater: (op: EditOp) => EditOp,
): EditOp[] {
  return ops.map((o) => (o.id === opId && o.op === 'masked' ? updater(o) : o));
}

export function appendMaskShape(ops: readonly EditOp[], opId: string, shape: MaskShape): EditOp[] {
  return updateMaskedOp(ops, opId, (op) => {
    const shapes = readMaskShapes(op);
    if (shapes.length >= 32) return op;
    const nextShape: MaskShape = {
      ...structuredClone(shape),
      id: shape.id && !shapes.some((s) => s.id === shape.id) ? shape.id : nextMaskShapeId(shapes),
    };
    const maskObj = (op.params['mask'] as Record<string, unknown>) ?? {};
    return {
      ...op,
      params: {
        ...op.params,
        mask: {
          ...maskObj,
          shapes: [...shapes, nextShape],
        },
      },
    };
  });
}

export function updateMaskShape(
  ops: readonly EditOp[],
  opId: string,
  shapeId: string,
  patch: Record<string, unknown>,
): EditOp[] {
  return updateMaskedOp(ops, opId, (op) => {
    const shapes = readMaskShapes(op);
    const maskObj = (op.params['mask'] as Record<string, unknown>) ?? {};
    return {
      ...op,
      params: {
        ...op.params,
        mask: {
          ...maskObj,
          shapes: shapes.map((s) =>
            s.id === shapeId ? ({ ...s, ...structuredClone(patch) } as MaskShape) : s,
          ),
        },
      },
    };
  });
}

export function toggleMaskShape(ops: readonly EditOp[], opId: string, shapeId: string): EditOp[] {
  return updateMaskedOp(ops, opId, (op) => {
    const shapes = readMaskShapes(op);
    const maskObj = (op.params['mask'] as Record<string, unknown>) ?? {};
    return {
      ...op,
      params: {
        ...op.params,
        mask: {
          ...maskObj,
          shapes: shapes.map((s) =>
            s.id === shapeId ? { ...s, enabled: s.enabled === false } : s,
          ),
        },
      },
    };
  });
}

/** Toggles all mask shapes whose `id` begins with `prefix` (e.g. a wrinkle zone across L/R). */
export function setMaskShapesEnabledByPrefix(
  ops: readonly EditOp[],
  opId: string,
  prefix: string,
  enabled: boolean,
): EditOp[] {
  return updateMaskedOp(ops, opId, (op) => {
    const shapes = readMaskShapes(op);
    const maskObj = (op.params['mask'] as Record<string, unknown>) ?? {};
    return {
      ...op,
      params: {
        ...op.params,
        mask: {
          ...maskObj,
          shapes: shapes.map((s) => (s.id.startsWith(prefix) ? { ...s, enabled } : s)),
        },
      },
    };
  });
}

export function removeMaskShape(ops: readonly EditOp[], opId: string, shapeId: string): EditOp[] {
  return updateMaskedOp(ops, opId, (op) => {
    const shapes = readMaskShapes(op);
    const maskObj = (op.params['mask'] as Record<string, unknown>) ?? {};
    return {
      ...op,
      params: {
        ...op.params,
        mask: {
          ...maskObj,
          shapes: shapes.filter((s) => s.id !== shapeId),
        },
      },
    };
  });
}

/**
 * Updates or appends a sub-op of `subOpType` inside `masked.params.ops`.
 * Keeps a `neutralize` sub-op on `role: 'teeth'` masks even when sliders are 0 so `floorB`
 * calibration is never lost while dragging sliders.
 */
export function upsertMaskSubOp(
  ops: readonly EditOp[],
  opId: string,
  subOpType: KnownOpType,
  params: Record<string, unknown>,
): EditOp[] {
  return updateMaskedOp(ops, opId, (op) => {
    const subs = readMaskSubOps(op);
    const idx = subs.findIndex((s) => s.op === subOpType);
    const neutral = isNeutralParams(subOpType, params);
    const keepNeutralTeeth =
      (op.params['role'] === 'teeth' && subOpType === 'neutralize') ||
      (op.params['retouchRole'] === 'skin' &&
        (subOpType === 'skinSmooth' || subOpType === 'skinTone')) ||
      (op.params['retouchRole'] === 'wrinkles' && subOpType === 'wrinkleReduce') ||
      (op.params['retouchRole'] === 'underEyes' &&
        (subOpType === 'skinSmooth' || subOpType === 'neutralize'));

    let nextSubs: EditOp[];
    if (idx >= 0) {
      if (neutral && !keepNeutralTeeth) {
        nextSubs = subs.filter((_, i) => i !== idx);
      } else {
        nextSubs = subs.map((s, i) =>
          i === idx ? { ...s, enabled: true, params: cloneParams(params) } : s,
        );
      }
    } else if (neutral && !keepNeutralTeeth) {
      return op;
    } else {
      if (subs.length >= 32) return op;
      nextSubs = [
        ...subs,
        {
          id: nextOpId(subs),
          op: subOpType,
          enabled: true,
          params: cloneParams(params),
        },
      ];
    }
    return {
      ...op,
      params: {
        ...op.params,
        ops: nextSubs,
      },
    };
  });
}

// ---- Spot Heal & Canonical Retouch Ordering helpers (`E41`, `E43`) -------------------------

let spotIdCounter = 0;

/** Generates a unique spot ID (`sp_<base36>`) inside a `spotHeal` op's `spots` array. */
export function nextSpotId(existing: readonly SpotHealEntry[] = []): string {
  const used = new Set(existing.map((s) => s.id));
  for (let i = 0; i < 10_000; i++) {
    spotIdCounter += 1;
    const candidate = `sp_${spotIdCounter.toString(36)}`;
    if (!used.has(candidate)) return candidate;
  }
  return `sp_${Date.now().toString(36)}`;
}

export function readSpots(op: EditOp | null | undefined): readonly SpotHealEntry[] {
  if (!op || op.op !== 'spotHeal') return [];
  const raw = op.params['spots'];
  return Array.isArray(raw) ? (raw as SpotHealEntry[]) : [];
}

export function readContourFaces(op: EditOp | null | undefined): readonly FaceContourFace[] {
  if (!op || op.op !== 'faceContour') return [];
  const raw = op.params['faces'];
  return Array.isArray(raw) ? (raw as FaceContourFace[]) : [];
}

/**
 * Identifies a portrait retouch op slot so re-applying Quick/Pro Portrait replaces prior portrait
 * ops of the same role without disturbing tonal, crop or unknown future ops (`E41`, `A78`).
 */
export function portraitSlotKey(op: EditOp): string | null {
  if (op.op === 'spotHeal') return 'spotHeal';
  if (op.op === 'lineHeal') return 'lineHeal';
  if (op.op === 'faceContour') return 'faceContour';
  if (op.op === 'masked') {
    const rr = op.params['retouchRole'];
    if (typeof rr === 'string' && rr.length > 0) {
      if (rr === 'skin') {
        const subs = readMaskSubOps(op);
        if (subs.some((s) => s.op === 'skinTone') && !subs.some((s) => s.op === 'skinSmooth')) {
          return 'masked:rr:skinTone';
        }
      }
      return `masked:rr:${rr}`;
    }
    const role = op.params['role'];
    if (role === 'teeth' || role === 'eyes') return `masked:role:${role}`;
  }
  return null;
}

/**
 * Replaces matching portrait retouch slots and inserts newly generated ops in canonical `E41`
 * order (`spotHeal` -> `masked` -> `faceContour` -> `crop`) with fresh unique IDs.
 */
export function mergePortraitOpsCanonical(
  existing: readonly EditOp[],
  generated: readonly EditOp[],
): { readonly ops: EditOp[]; readonly firstCreatedId: string | null } {
  const incomingKeys = new Set<string>();
  for (const op of generated) {
    const key = portraitSlotKey(op);
    if (key) incomingKeys.add(key);
  }
  let out = existing.filter((o) => {
    const key = portraitSlotKey(o);
    return !key || !incomingKeys.has(key);
  });
  let firstCreatedId: string | null = null;
  for (const raw of generated) {
    const created: EditOp = {
      ...structuredClone(raw),
      id: nextOpId(out),
    };
    if (firstCreatedId === null) firstCreatedId = created.id;
    out = insertCanonicalRetouchOp(out, created);
  }
  return { ops: out, firstCreatedId };
}

/**
 * Inserts a newly created retouch op in canonical portrait order (`E41`):
 * `spotHeal` -> `masked` -> `faceContour` -> later geometry (`crop`).
 */
export function insertCanonicalRetouchOp(ops: readonly EditOp[], created: EditOp): EditOp[] {
  let insertAt = ops.length;
  if (created.op === 'spotHeal') {
    const firstLater = ops.findIndex(
      (o) => o.op === 'lineHeal' || o.op === 'masked' || o.op === 'faceContour' || o.op === 'crop',
    );
    if (firstLater >= 0) insertAt = firstLater;
  } else if (created.op === 'lineHeal') {
    const firstLater = ops.findIndex(
      (o) => o.op === 'masked' || o.op === 'faceContour' || o.op === 'crop',
    );
    if (firstLater >= 0) insertAt = firstLater;
  } else if (created.op === 'masked') {
    const firstContourOrCrop = ops.findIndex((o) => o.op === 'faceContour' || o.op === 'crop');
    if (firstContourOrCrop >= 0) insertAt = firstContourOrCrop;
  } else if (created.op === 'faceContour') {
    const firstCrop = ops.findIndex((o) => o.op === 'crop');
    if (firstCrop >= 0) insertAt = firstCrop;
  }
  return [...ops.slice(0, insertAt), created, ...ops.slice(insertAt)];
}

export function appendSpotToChain(
  ops: readonly EditOp[],
  spot: SpotHealEntry,
  label?: string,
): { readonly ops: EditOp[]; readonly opId: string; readonly spotId: string } {
  const idx = ops.findIndex((o) => o.op === 'spotHeal');
  if (idx >= 0) {
    const existing = ops[idx];
    const currentSpots = readSpots(existing);
    if (currentSpots.length >= 64) {
      return { ops: [...ops], opId: existing.id, spotId: currentSpots.at(-1)?.id ?? spot.id };
    }
    const id =
      spot.id && !currentSpots.some((s) => s.id === spot.id) ? spot.id : nextSpotId(currentSpots);
    const nextSpot: SpotHealEntry = { ...structuredClone(spot), id };
    const updated: EditOp = {
      ...existing,
      enabled: true,
      params: { ...existing.params, spots: [...currentSpots, nextSpot] },
    };
    return {
      ops: ops.map((o, i) => (i === idx ? updated : o)),
      opId: existing.id,
      spotId: id,
    };
  }
  const spotId = spot.id || nextSpotId();
  const created: EditOp = {
    id: nextOpId(ops),
    op: 'spotHeal',
    enabled: true,
    ...(label ? { label } : {}),
    params: { spots: [{ ...structuredClone(spot), id: spotId }] },
  };
  return {
    ops: insertCanonicalRetouchOp(ops, created),
    opId: created.id,
    spotId,
  };
}

export function updateSpotInOp(
  ops: readonly EditOp[],
  opId: string,
  spotId: string,
  patch: Partial<SpotHealEntry>,
): EditOp[] {
  return ops.map((o) => {
    if (o.id !== opId || o.op !== 'spotHeal') return o;
    const spots = readSpots(o);
    return {
      ...o,
      params: {
        ...o.params,
        spots: spots.map((s) => (s.id === spotId ? { ...s, ...structuredClone(patch) } : s)),
      },
    };
  });
}

export function removeSpotFromOp(ops: readonly EditOp[], opId: string, spotId: string): EditOp[] {
  const out: EditOp[] = [];
  for (const o of ops) {
    if (o.id !== opId || o.op !== 'spotHeal') {
      out.push(o);
      continue;
    }
    const remaining = readSpots(o).filter((s) => s.id !== spotId);
    if (remaining.length > 0) {
      out.push({ ...o, params: { ...o.params, spots: remaining } });
    }
  }
  return out;
}

// ---- Line Heal immutable helpers (`A80`, `E50`) --------------------------------------------

let lineStrokeIdCounter = 0;

/** Generates a unique stroke ID (`lh_<base36>`) inside a `lineHeal` op's `strokes` array. */
export function nextLineStrokeId(existing: readonly LineHealStroke[] = []): string {
  const used = new Set(existing.map((s) => s.id));
  for (let i = 0; i < 10_000; i++) {
    lineStrokeIdCounter += 1;
    const candidate = `lh_${lineStrokeIdCounter.toString(36)}`;
    if (!used.has(candidate)) return candidate;
  }
  return `lh_${Date.now().toString(36)}`;
}

export function readLineStrokes(op: EditOp | null | undefined): readonly LineHealStroke[] {
  if (!op || op.op !== 'lineHeal') return [];
  const raw = op.params['strokes'];
  return Array.isArray(raw) ? (raw as LineHealStroke[]) : [];
}

export function appendLineStrokeToChain(
  ops: readonly EditOp[],
  stroke: LineHealStroke,
  label?: string,
): { readonly ops: EditOp[]; readonly opId: string; readonly strokeId: string } {
  const idx = ops.findIndex((o) => o.op === 'lineHeal');
  if (idx >= 0) {
    const existing = ops[idx];
    const current = readLineStrokes(existing);
    if (current.length >= 64) {
      return { ops: [...ops], opId: existing.id, strokeId: current.at(-1)?.id ?? stroke.id };
    }
    const id =
      stroke.id && !current.some((s) => s.id === stroke.id) ? stroke.id : nextLineStrokeId(current);
    const nextStroke: LineHealStroke = { ...structuredClone(stroke), id };
    const updated: EditOp = {
      ...existing,
      enabled: true,
      params: { ...existing.params, strokes: [...current, nextStroke] },
    };
    return {
      ops: ops.map((o, i) => (i === idx ? updated : o)),
      opId: existing.id,
      strokeId: id,
    };
  }
  const strokeId = stroke.id || nextLineStrokeId();
  const created: EditOp = {
    id: nextOpId(ops),
    op: 'lineHeal',
    enabled: true,
    ...(label ? { label } : {}),
    params: { strokes: [{ ...structuredClone(stroke), id: strokeId }] },
  };
  return {
    ops: insertCanonicalRetouchOp(ops, created),
    opId: created.id,
    strokeId,
  };
}

export function updateLineStrokeInOp(
  ops: readonly EditOp[],
  opId: string,
  strokeId: string,
  patch: Partial<LineHealStroke>,
): EditOp[] {
  return ops.map((o) => {
    if (o.id !== opId || o.op !== 'lineHeal') return o;
    const strokes = readLineStrokes(o);
    return {
      ...o,
      params: {
        ...o.params,
        strokes: strokes.map((s) => (s.id === strokeId ? { ...s, ...structuredClone(patch) } : s)),
      },
    };
  });
}

export function removeLineStrokeFromOp(
  ops: readonly EditOp[],
  opId: string,
  strokeId: string,
): EditOp[] {
  const out: EditOp[] = [];
  for (const o of ops) {
    if (o.id !== opId || o.op !== 'lineHeal') {
      out.push(o);
      continue;
    }
    const remaining = readLineStrokes(o).filter((s) => s.id !== strokeId);
    if (remaining.length > 0) {
      out.push({ ...o, params: { ...o.params, strokes: remaining } });
    }
  }
  return out;
}
