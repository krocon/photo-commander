import { Injectable } from '@angular/core';
import { FsError } from '../app/core/errors/fs-error';
import { PhotoEntry } from '../app/core/photos/photos.models';
import { SidecarApi } from '../app/core/sidecar/sidecar-api';
import {
  applyTagsPatch,
  CreatedVariant,
  emptyItemState,
  ItemState,
  PhotoTagsPatch,
} from '../app/core/sidecar/sidecar.models';
import { photo, variantPhoto } from './fixtures';

export interface SetTagsCall {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly patch: PhotoTagsPatch;
}

export interface CreateVariantCall {
  readonly scanId: string;
  readonly sourcePhotoId: string;
  readonly fromPhotoId: string | null;
  readonly label: string | null;
}

export interface RenameVariantCall {
  readonly scanId: string;
  readonly photoId: string;
  readonly label: string | null;
}

export interface DeleteVariantCall {
  readonly scanId: string;
  readonly photoId: string;
}

/** Test double of `SidecarApi` (never import in app code): tag & variant states in memory. */
@Injectable()
export class FakeSidecarApi extends SidecarApi {
  readonly calls: SetTagsCall[] = [];
  readonly createCalls: CreateVariantCall[] = [];
  readonly renameCalls: RenameVariantCall[] = [];
  readonly deleteCalls: DeleteVariantCall[] = [];
  readonly states = new Map<string, ItemState>();
  /** Optional base entries to clone when creating variants in tests. */
  readonly entries = new Map<string, PhotoEntry>();
  private readonly nextVariant = new Map<string, number>();

  failSetTags: FsError | null = null;
  failCreateVariant: FsError | null = null;
  failRenameVariant: FsError | null = null;
  failDeleteVariant: FsError | null = null;

  /** Optional custom responder (e.g. deferred promise to test optimistic updates and rollback). */
  responder:
    | ((scanId: string, photoIds: readonly string[], patch: PhotoTagsPatch) => Promise<ItemState[]>)
    | null = null;

  /** Seeds known photos so `createVariant` clones their metadata and picks the next variant number. */
  seed(photos: readonly PhotoEntry[]): void {
    for (const p of photos) {
      this.entries.set(p.id, p);
      if (p.variant !== null) {
        const n = Number(p.variant);
        if (Number.isFinite(n)) {
          this.nextVariant.set(p.sourceId, Math.max(this.nextVariant.get(p.sourceId) ?? 0, n));
        }
      }
    }
  }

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

  createVariant(
    scanId: string,
    sourcePhotoId: string,
    fromPhotoId: string | null = null,
    label: string | null = null,
  ): Promise<CreatedVariant> {
    this.createCalls.push({ scanId, sourcePhotoId, fromPhotoId, label });
    if (this.failCreateVariant) return Promise.reject(this.failCreateVariant);
    const n = (this.nextVariant.get(sourcePhotoId) ?? 0) + 1;
    this.nextVariant.set(sourcePhotoId, n);
    const variant = String(n).padStart(2, '0');
    const base =
      this.entries.get(sourcePhotoId) ??
      photo(sourcePhotoId.replace(/^id-/, '') || 'photo.jpg', {
        id: sourcePhotoId,
        sourceId: sourcePhotoId,
      });
    const cleanLabel = label?.trim() ? label.trim() : undefined;
    const entry = variantPhoto(base, variant, {
      ...(cleanLabel !== undefined ? { variantLabel: cleanLabel } : {}),
    });
    const copiedTags = fromPhotoId
      ? (this.states.get(fromPhotoId)?.tags ?? emptyItemState(entry.id).tags)
      : emptyItemState(entry.id).tags;
    const state: ItemState = {
      id: entry.id,
      tags: copiedTags,
      opCount: 0,
      ...(cleanLabel !== undefined ? { variantLabel: cleanLabel } : {}),
    };
    this.entries.set(entry.id, entry);
    this.states.set(entry.id, state);
    return Promise.resolve({ entry, state });
  }

  renameVariant(scanId: string, photoId: string, label: string | null): Promise<ItemState> {
    this.renameCalls.push({ scanId, photoId, label });
    if (this.failRenameVariant) return Promise.reject(this.failRenameVariant);
    const current = this.states.get(photoId) ?? emptyItemState(photoId);
    const cleanLabel = label?.trim() ? label.trim() : undefined;
    const next: ItemState = {
      id: current.id,
      tags: current.tags,
      opCount: current.opCount,
      ...(current.editHash !== undefined ? { editHash: current.editHash } : {}),
      ...(cleanLabel !== undefined ? { variantLabel: cleanLabel } : {}),
    };
    this.states.set(photoId, next);
    return Promise.resolve(next);
  }

  deleteVariant(scanId: string, photoId: string): Promise<void> {
    this.deleteCalls.push({ scanId, photoId });
    if (this.failDeleteVariant) return Promise.reject(this.failDeleteVariant);
    this.states.delete(photoId);
    this.entries.delete(photoId);
    return Promise.resolve();
  }
}
