import { describe, expect, it } from 'vitest';
import type { EditOp } from '../../core/sidecar/sidecar.models';
import {
  addOp,
  addRotateStep,
  EditHistory,
  moveOp,
  removeOp,
  resetAllKnown,
  toggleFlipAxis,
  toggleOp,
  upsertFromSlider,
} from './action-chain.logic';

const op = (id: string, type: string, params: Record<string, unknown>, enabled = true): EditOp => ({
  id,
  op: type,
  enabled,
  params,
});

describe('action-chain.logic', () => {
  it('adds, updates, and removes neutral ops from sliders (E29)', () => {
    const r1 = upsertFromSlider([], 'exposure', { ev: 0.5 });
    expect(r1.ops).toHaveLength(1);
    expect(r1.ops[0].op).toBe('exposure');
    expect(r1.ops[0].params).toEqual({ ev: 0.5 });

    // Dragging the same slider updates the existing op in place
    const r2 = upsertFromSlider(r1.ops, 'exposure', { ev: 1.25 });
    expect(r2.ops).toHaveLength(1);
    expect(r2.ops[0].id).toBe(r1.ops[0].id);
    expect(r2.ops[0].params).toEqual({ ev: 1.25 });

    // Resetting slider back to neutral 0 removes the useless op
    const r3 = upsertFromSlider(r2.ops, 'exposure', { ev: 0 });
    expect(r3.ops).toEqual([]);
  });

  it('appends a new op when a non-commutative barrier lies behind an older op', () => {
    const chain = [
      op('1', 'exposure', { ev: 0.4 }),
      op('2', 'monochrome', { red: 0.3, green: 0.59, blue: 0.11 }),
    ];
    const r = upsertFromSlider(chain, 'exposure', { ev: 0.2 });
    expect(r.ops).toHaveLength(3);
    expect(r.ops[0].params).toEqual({ ev: 0.4 });
    expect(r.ops[2].op).toBe('exposure');
    expect(r.ops[2].params).toEqual({ ev: 0.2 });

    // Unless that earlier op is explicitly selected
    const rSel = upsertFromSlider(chain, 'exposure', { ev: 0.9 }, '1');
    expect(rSel.ops).toHaveLength(2);
    expect(rSel.ops[0].params).toEqual({ ev: 0.9 });
  });

  it('removes any op at start, middle, or end cleanly (A52)', () => {
    const chain = [
      op('a', 'whiteBalance', { temperature: 10, tint: 0 }),
      op('b', 'exposure', { ev: 0.5 }),
      op('c', 'contrast', { value: 20 }),
      op('d', 'crop', { x: 0.1, y: 0.1, width: 0.8, height: 0.8, angle: 0 }),
    ];
    expect(removeOp(chain, 'a').map((o) => o.id)).toEqual(['b', 'c', 'd']);
    expect(removeOp(chain, 'c').map((o) => o.id)).toEqual(['a', 'b', 'd']);
    expect(removeOp(chain, 'd').map((o) => o.id)).toEqual(['a', 'b', 'c']);
  });

  it('toggles, reorders, adds duplicates, and preserves unknown ops on reset (A50)', () => {
    const chain = [
      op('1', 'exposure', { ev: 0.5 }),
      op('2', 'futureAiDenoise', { strength: 0.8 }),
      op('3', 'contrast', { value: 15 }),
    ];
    const toggled = toggleOp(chain, '1');
    expect(toggled[0].enabled).toBe(false);

    const moved = moveOp(toggled, '3', 0);
    expect(moved.map((o) => o.id)).toEqual(['3', '1', '2']);

    const added = addOp(moved, 'curves');
    expect(added.ops).toHaveLength(4);
    expect(added.ops[3].op).toBe('curves');

    const reset = resetAllKnown(added.ops);
    expect(reset).toEqual([op('2', 'futureAiDenoise', { strength: 0.8 })]);
  });

  it('combines adjacent rotate and flip steps cleanly', () => {
    const r1 = addRotateStep([], 90);
    const r2 = addRotateStep(r1.ops, 90);
    expect(r2.ops).toHaveLength(1);
    expect(r2.ops[0].params).toEqual({ degrees: 180 });
    const r3 = addRotateStep(r2.ops, 90);
    const r4 = addRotateStep(r3.ops, 90);
    expect(r4.ops).toEqual([]);

    const f1 = toggleFlipAxis([], 'horizontal');
    expect(f1.ops[0].params).toEqual({ horizontal: true, vertical: false });
    const f2 = toggleFlipAxis(f1.ops, 'vertical');
    expect(f2.ops[0].params).toEqual({ horizontal: true, vertical: true });
    const f3 = toggleFlipAxis(f2.ops, 'horizontal');
    const f4 = toggleFlipAxis(f3.ops, 'vertical');
    expect(f4.ops).toEqual([]);
  });

  it('coalesces continuous slider gestures into one undo step and undoes middle deletion', () => {
    const history = new EditHistory();
    let ops: EditOp[] = [
      op('1', 'exposure', { ev: 0.5 }),
      op('2', 'contrast', { value: 20 }),
      op('3', 'saturation', { value: 10 }),
    ];

    // Gesture: 3 intermediate slider frames become 1 undo step
    history.beginGesture(ops);
    ops = upsertFromSlider(ops, 'saturation', { value: 20 }).ops;
    ops = upsertFromSlider(ops, 'saturation', { value: 30 }).ops;
    ops = upsertFromSlider(ops, 'saturation', { value: 40 }).ops;
    expect(history.commitGesture(ops)).toBe(true);
    expect(history.canUndo).toBe(true);

    // Delete middle op '2' (contrast)
    const beforeDelete = ops;
    ops = removeOp(ops, '2');
    history.record(beforeDelete, ops);
    expect(ops.map((o) => o.id)).toEqual(['1', '3']);

    // Undo restores contrast in the middle
    ops = history.undo(ops)!;
    expect(ops.map((o) => o.id)).toEqual(['1', '2', '3']);
    expect(ops[2].params).toEqual({ value: 40 });

    // Undo again reverts the whole saturation drag in one step
    ops = history.undo(ops)!;
    expect(ops[2].params).toEqual({ value: 10 });
    expect(history.canUndo).toBe(false);

    // Redo steps back forward
    ops = history.redo(ops)!;
    expect(ops[2].params).toEqual({ value: 40 });
    ops = history.redo(ops)!;
    expect(ops.map((o) => o.id)).toEqual(['1', '3']);
    expect(history.canRedo).toBe(false);
  });
});
