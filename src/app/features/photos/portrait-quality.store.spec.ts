import { TestBed } from '@angular/core/testing';
import { PhotoQualityReport } from '../../core/sidecar/sidecar.models';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { PhotosStore } from './photos.store';
import { PortraitQualityStore } from './portrait-quality.store';

function makeReport(
  photoId: string,
  sharpness: number,
  blink: 'open' | 'squinting' | 'closed',
): PhotoQualityReport {
  return {
    photoId,
    faceCount: 1,
    anyClosed: blink === 'closed',
    anySquinting: blink === 'squinting',
    bestSharpness: sharpness,
    primaryEye: [0.45, 0.35],
    faces: [
      {
        faceIndex: 0,
        bounds: { x: 0.3, y: 0.2, width: 0.4, height: 0.5 },
        leftEye: [0.45, 0.35],
        rightEye: [0.55, 0.35],
        bestEye: [0.45, 0.35],
        ear: blink === 'closed' ? 0.12 : blink === 'squinting' ? 0.2 : 0.3,
        blink,
        sharpness,
      },
    ],
  };
}

describe('PortraitQualityStore (A79, E47)', () => {
  it('analyzes in batches of 20, caches results, filters closed eyes and sorts by sharpness', async () => {
    const f = fakes();
    const list = photos(25);
    await openWith(f.photos, list);
    f.sidecar.qualityByPhoto.set(list[0].id, makeReport(list[0].id, 62, 'open'));
    f.sidecar.qualityByPhoto.set(list[1].id, makeReport(list[1].id, 95, 'closed'));
    f.sidecar.qualityByPhoto.set(list[2].id, makeReport(list[2].id, 88, 'open'));
    f.sidecar.qualityByPhoto.set(list[3].id, makeReport(list[3].id, 77, 'squinting'));

    const store = TestBed.inject(PhotosStore);
    const quality = TestBed.inject(PortraitQualityStore);
    const scanId = store.opened()!.scanId;

    const done = await quality.analyzeBatch(
      scanId,
      list.map((p) => p.id),
    );
    expect(done).toBe(25);
    expect(f.sidecar.analyzeQualityCalls.map((c) => c.photoIds.length)).toEqual([20, 5]);
    // Sharpest open-eye photo skips closed-eye list[1] even though its score is 95.
    expect(quality.sharpestPhotoId()).toBe(list[2].id);

    // Repeating analysis uses cache and issues zero new backend calls.
    await quality.analyzeBatch(
      scanId,
      list.map((p) => p.id),
    );
    expect(f.sidecar.analyzeQualityCalls.length).toBe(2);

    // Open-eyes filter hides list[1] (closed) while keeping open & squinting photos.
    quality.toggleOpenEyesOnly();
    expect(store.filtered()).toBe(true);
    expect(store.visible().some((p) => p.id === list[1].id)).toBe(false);
    expect(store.visible().length).toBe(24);

    // Sharpest sort puts list[2] (88) first.
    quality.toggleSortBySharpness();
    expect(store.visible()[0].id).toBe(list[2].id);

    // Clearing filter resets quality filters without discarding cached reports.
    store.clearFilter();
    expect(quality.openEyesOnly()).toBe(false);
    expect(quality.sortBySharpness()).toBe(false);
    expect(quality.hasReports()).toBe(true);
  });
});
