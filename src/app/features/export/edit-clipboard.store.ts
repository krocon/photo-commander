import { computed, Injectable, signal } from '@angular/core';
import type { EditOp, EditOpTemplate } from '../../core/sidecar/sidecar.models';
import { isKnownOp } from '../editor/action-chain.logic';

/**
 * In-memory edit-ops clipboard shared between the grid, large view and editor (`E32`).
 * Also remembers whether the Presets dialog was opened in `'apply'` or `'save'` mode.
 */
@Injectable({ providedIn: 'root' })
export class EditClipboardStore {
  readonly sourceName = signal<string | null>(null);
  readonly ops = signal<readonly EditOpTemplate[]>([]);
  readonly presetsMode = signal<'apply' | 'save'>('apply');

  readonly hasOps = computed(() => this.ops().length > 0);

  copyFromOps(sourceName: string, ops: readonly EditOp[]): number {
    const templates: EditOpTemplate[] = ops
      .filter((o) => o.enabled && isKnownOp(o.op))
      .map((o) => ({
        op: o.op,
        enabled: true,
        ...(o.label ? { label: o.label } : {}),
        params: structuredClone(o.params),
      }));
    this.sourceName.set(sourceName);
    this.ops.set(templates);
    return templates.length;
  }

  clear(): void {
    this.sourceName.set(null);
    this.ops.set([]);
  }
}
