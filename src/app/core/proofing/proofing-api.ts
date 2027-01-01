import { Injectable } from '@angular/core';
import { httpProofingGet, httpProofingPost } from '../backend/http';
import type { ProofingPick } from '../sidecar/sidecar.models';

export interface ProofingGallerySummary {
  readonly id: string;
  readonly name: string;
  readonly photoCount: number;
  readonly favoriteCount: number;
}

export interface ProofingGalleriesResponse {
  readonly galleries: readonly ProofingGallerySummary[];
  readonly watermarked: boolean;
}

export interface ProofingPhotoItem {
  readonly id: string;
  readonly name: string;
  readonly thumbUrl: string;
  readonly previewUrl: string;
  readonly pick: ProofingPick;
}

export interface ProofingPhotosResponse {
  readonly galleryId: string;
  readonly galleryName: string;
  readonly photos: readonly ProofingPhotoItem[];
}

export interface ProofingPickRequest {
  readonly galleryId: string;
  readonly photoId: string;
  readonly favorite: boolean;
  readonly rating: number;
  readonly comment: string;
}

export interface ProofingPickResponse {
  readonly ok: boolean;
  readonly pick: ProofingPick;
}

/** Transport facade for the isolated Unraid client proofing endpoints (`A5`, `A88`). */
export abstract class ProofingApi {
  abstract listGalleries(): Promise<ProofingGalleriesResponse>;
  abstract listPhotos(galleryId: string): Promise<ProofingPhotosResponse>;
  abstract savePick(req: ProofingPickRequest): Promise<ProofingPickResponse>;
}

@Injectable()
export class BackendProofingApi extends ProofingApi {
  listGalleries(): Promise<ProofingGalleriesResponse> {
    return httpProofingGet<ProofingGalleriesResponse>('/api/proofing/galleries');
  }

  listPhotos(galleryId: string): Promise<ProofingPhotosResponse> {
    return httpProofingGet<ProofingPhotosResponse>(
      `/api/proofing/photos?gallery=${encodeURIComponent(galleryId)}`,
    );
  }

  savePick(req: ProofingPickRequest): Promise<ProofingPickResponse> {
    return httpProofingPost<ProofingPickResponse>('/api/proofing/pick', req);
  }
}
