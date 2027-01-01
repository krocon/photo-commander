import { Injectable } from '@angular/core';
import { call } from '../backend/call';
import { CreatedVariant, EditOp, ItemState, PhotoSidecar, PhotoTagsPatch } from './sidecar.models';

/** Typed facade for sidecar tag, variant and edit recipe updates; tests bind `FakeSidecarApi`. */
export abstract class SidecarApi {
  abstract setTags(
    scanId: string,
    photoIds: readonly string[],
    patch: PhotoTagsPatch,
  ): Promise<ItemState[]>;

  abstract createVariant(
    scanId: string,
    sourcePhotoId: string,
    fromPhotoId?: string | null,
    label?: string | null,
  ): Promise<CreatedVariant>;

  abstract renameVariant(scanId: string, photoId: string, label: string | null): Promise<ItemState>;

  abstract deleteVariant(scanId: string, photoId: string): Promise<void>;

  abstract getSidecar(scanId: string, photoId: string): Promise<PhotoSidecar>;

  abstract saveSidecar(
    scanId: string,
    photoId: string,
    ops: readonly EditOp[],
    label?: string | null,
  ): Promise<PhotoSidecar>;
}

@Injectable()
export class BackendSidecarApi extends SidecarApi {
  setTags(
    scanId: string,
    photoIds: readonly string[],
    patch: PhotoTagsPatch,
  ): Promise<ItemState[]> {
    return call<ItemState[]>('set_tags', { scanId, photoIds, patch });
  }

  createVariant(
    scanId: string,
    sourcePhotoId: string,
    fromPhotoId?: string | null,
    label?: string | null,
  ): Promise<CreatedVariant> {
    return call<CreatedVariant>('create_variant', {
      scanId,
      sourcePhotoId,
      fromPhotoId: fromPhotoId ?? null,
      label: label ?? null,
    });
  }

  renameVariant(scanId: string, photoId: string, label: string | null): Promise<ItemState> {
    return call<ItemState>('rename_variant', { scanId, photoId, label });
  }

  deleteVariant(scanId: string, photoId: string): Promise<void> {
    return call<void>('delete_variant', { scanId, photoId });
  }

  getSidecar(scanId: string, photoId: string): Promise<PhotoSidecar> {
    return call<PhotoSidecar>('get_sidecar', { scanId, photoId });
  }

  saveSidecar(
    scanId: string,
    photoId: string,
    ops: readonly EditOp[],
    label?: string | null,
  ): Promise<PhotoSidecar> {
    return call<PhotoSidecar>(
      'save_sidecar',
      label === undefined ? { scanId, photoId, ops } : { scanId, photoId, ops, label },
    );
  }
}
