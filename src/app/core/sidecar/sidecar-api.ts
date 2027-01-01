import { Injectable } from '@angular/core';
import { call } from '../backend/call';
import { ItemState, PhotoTagsPatch } from './sidecar.models';

/** Typed facade for sidecar tag updates; tests bind `FakeSidecarApi`. */
export abstract class SidecarApi {
  abstract setTags(
    scanId: string,
    photoIds: readonly string[],
    patch: PhotoTagsPatch,
  ): Promise<ItemState[]>;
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
}
