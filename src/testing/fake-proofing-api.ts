import { Injectable } from '@angular/core';
import {
  ProofingApi,
  ProofingGalleriesResponse,
  ProofingGallerySummary,
  ProofingPhotoItem,
  ProofingPhotosResponse,
  ProofingPickRequest,
  ProofingPickResponse,
} from '../app/core/proofing/proofing-api';
import type { ProofingPick } from '../app/core/sidecar/sidecar.models';

/** In-memory test double for `ProofingApi` (`A5`, `A88`). */
@Injectable()
export class FakeProofingApi extends ProofingApi {
  galleries: ProofingGallerySummary[] = [];
  watermarked = false;
  readonly photosByGallery = new Map<string, ProofingPhotoItem[]>();
  readonly savedPicks: ProofingPickRequest[] = [];
  failSave = false;

  listGalleries(): Promise<ProofingGalleriesResponse> {
    return Promise.resolve({
      galleries: this.galleries.map((g) => ({ ...g })),
      watermarked: this.watermarked,
    });
  }

  listPhotos(galleryId: string): Promise<ProofingPhotosResponse> {
    const gal = this.galleries.find((g) => g.id === galleryId);
    const photos = this.photosByGallery.get(galleryId) ?? [];
    return Promise.resolve({
      galleryId,
      galleryName: gal?.name ?? galleryId,
      photos: photos.map((p) => ({ ...p, pick: { ...p.pick } })),
    });
  }

  savePick(req: ProofingPickRequest): Promise<ProofingPickResponse> {
    this.savedPicks.push({ ...req });
    if (this.failSave) {
      return Promise.reject({ code: 'io', message: 'save failed' });
    }
    const pick: ProofingPick = {
      favorite: req.favorite,
      rating: req.rating,
      comment: req.comment.trim(),
      updatedAt: new Date().toISOString(),
    };
    const list = this.photosByGallery.get(req.galleryId);
    if (list) {
      const idx = list.findIndex((p) => p.id === req.photoId);
      if (idx >= 0) {
        list[idx] = { ...list[idx], pick };
      }
      const gIdx = this.galleries.findIndex((g) => g.id === req.galleryId);
      if (gIdx >= 0) {
        const favoriteCount = list.filter((p) => p.pick.favorite).length;
        this.galleries[gIdx] = { ...this.galleries[gIdx], favoriteCount };
      }
    }
    return Promise.resolve({ ok: true, pick });
  }
}
