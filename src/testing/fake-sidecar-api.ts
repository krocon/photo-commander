import { Injectable } from '@angular/core';
import { FsError } from '../app/core/errors/fs-error';
import { SidecarApi } from '../app/core/sidecar/sidecar-api';
import {
  applyTagsPatch,
  emptyItemState,
  ItemState,
  PhotoTagsPatch,
} from '../app/core/sidecar/sidecar.models';

export interface SetTagsCall {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly patch: PhotoTagsPatch;
}

/** Test double of `SidecarApi` (never import in app code): tag states in memory. */
@Injectable()
export class FakeSidecarApi extends SidecarApi {
  readonly calls: SetTagsCall[] = [];
  readonly states = new Map<string, ItemState>();
  failSetTags: FsError | null = null;
  /** Optional custom responder (e.g. deferred promise to test optimistic updates and rollback). */
  responder:
    | ((scanId: string, photoIds: readonly string[], patch: PhotoTagsPatch) => Promise<ItemState[]>)
    | null = null;

  setTags(
    scanId: string,
    photoIds: readonly string[],
    patch: PhotoTagsPatch,
  ): Promise<ItemState[]> {
    this.calls.push({ scanId, photoIds: [...photoIds], patch: { ...patch } });
    if (this.responder) return this.responder(scanId, photoIds, patch);
    if (this.failSetTags) return Promise.reject(this.failSetTags);
    const now = new Date().toISOString();
    const out = photoIds.map((id) => {
      const current = this.states.get(id) ?? emptyItemState(id);
      const next: ItemState = {
        ...current,
        tags: { ...applyTagsPatch(current.tags, patch), updatedAt: now },
      };
      this.states.set(id, next);
      return next;
    });
    return Promise.resolve(out);
  }
}
