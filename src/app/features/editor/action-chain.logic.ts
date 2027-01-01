/**
 * Pure, immutable action-chain operations and undo/redo history (`A52`, `E29`).
 *
 * Every mutation returns a new `EditOp[]` array without touching previous snapshots.
 * Deleting, disabling, editing or moving any op (start, middle, end) always leaves a valid chain,
 * and unknown future ops (`!isKnownOp`) are preserved untouched.
 */
import type { EditOp } from '../../core/sidecar/sidecar.models';
import {
  DEFAULT_MONO_BLUE,
  DEFAULT_MONO_GREEN,
  DEFAULT_MONO_RED,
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
  'rotate',
  'flip',
  'crop',
  'sharpen',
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
    case 'rotate':
      return { degrees: 90 };
    case 'flip':
      return { horizontal: false, vertical: false };
    case 'crop':
      return { x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: 'free' };
    case 'sharpen':
      return { amount: 0, radius: 1.0 };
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
    case 'monochrome':
    case 'rotate':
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
