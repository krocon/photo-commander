import { TestBed } from '@angular/core/testing';
import { ActionService } from '../../core/actions/action.service';
import { PhotoQualityReport } from '../../core/sidecar/sidecar.models';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { PhotosStore } from '../photos/photos.store';
import { LibraryStore } from '../library/library.store';
import { PortraitQualityStore } from '../photos/portrait-quality.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewActions } from '../shell/view-actions';
import { CompareView } from './compare-view';
import { CompareStore } from './compare.store';
import { ViewerStore } from './viewer.store';

function qualityReport(
  photoId: string,
  opts: Partial<PhotoQualityReport> = {},
): PhotoQualityReport {
  const eye = opts.primaryEye ?? [0.4, 0.35];
  const sharpness = opts.bestSharpness ?? 82;
  const anyClosed = opts.anyClosed ?? false;
  const anySquinting = opts.anySquinting ?? false;
  return {
    photoId,
    faceCount: 1,
    anyClosed,
    anySquinting,
    bestSharpness: sharpness,
    primaryEye: eye,
    faces: [
      {
        faceIndex: 0,
        bounds: { x: 0.25, y: 0.2, width: 0.4, height: 0.5 },
        leftEye: eye,
        rightEye: [eye[0] + 0.1, eye[1]],
        bestEye: eye,
        ear: anyClosed ? 0.12 : anySquinting ? 0.2 : 0.3,
        blink: anyClosed ? 'closed' : anySquinting ? 'squinting' : 'open',
        sharpness,
      },
    ],
    ...opts,
  };
}

describe('CompareView (E48)', () => {
  async function mount(count = 4, selectIds?: string[]) {
    const f = fakes({ writable: true });
    TestBed.inject(LibraryStore).state.set(f.library.state);
    TestBed.inject(ViewActions).register();
    const list = photos(count);
    await openWith(f.photos, list);
    f.sidecar.seed(list);
    f.sidecar.qualityByPhoto.set(
      list[0].id,
      qualityReport(list[0].id, { primaryEye: [0.3, 0.3], bestSharpness: 91 }),
    );
    f.sidecar.qualityByPhoto.set(
      list[1].id,
      qualityReport(list[1].id, { primaryEye: [0.7, 0.4], bestSharpness: 74, anySquinting: true }),
    );
    if (list[2]) {
      f.sidecar.qualityByPhoto.set(
        list[2].id,
        qualityReport(list[2].id, { primaryEye: [0.5, 0.35], bestSharpness: 55, anyClosed: true }),
      );
    }

    const selection = TestBed.inject(SelectionStore);
    if (selectIds) {
      for (const id of selectIds) selection.toggle(id);
    }

    const actions = TestBed.inject(ActionService);
    const compare = TestBed.inject(CompareStore);
    const store = TestBed.inject(PhotosStore);
    const viewer = TestBed.inject(ViewerStore);
    const quality = TestBed.inject(PortraitQualityStore);

    actions.run('photos.compareSelected');
    const fixture = TestBed.createComponent(CompareView);
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    return { f, list, fixture, actions, compare, store, viewer, quality };
  }

  it('opens 2–4 photos, renders quad layout for 3–4, and analyzes eye sharpness read-only', async () => {
    const { list, fixture, compare } = await mount(4, [
      'id-IMG_0001.jpg',
      'id-IMG_0002.jpg',
      'id-IMG_0003.jpg',
    ]);
    expect(compare.open()).toBe(true);
    expect(compare.photoIds()).toEqual([list[0].id, list[1].id, list[2].id]);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelectorAll('.tile').length).toBe(3);
    expect(el.querySelector('.tiles')?.classList.contains('quad')).toBe(true);

    const pills = [...el.querySelectorAll('.quality-pill')].map((n) => n.textContent?.trim());
    expect(pills[0]).toContain('91');
    expect(pills[1]).toContain('74');
    expect(pills[2]).toContain('55');
  });

  it('supports synchronized 100 % individual eye-zoom and shared panning', async () => {
    const { list, fixture, compare } = await mount(2);
    expect(compare.photoIds()).toEqual([list[0].id, list[1].id]);
    expect(compare.synced()).toBe(true);

    compare.toggleEyeZoom();
    fixture.detectChanges();
    const imgs = (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLImageElement>(
      '.tile-stage img',
    );
    const t0 = imgs[0].style.transform;
    const t1 = imgs[1].style.transform;
    // Different primaryEye coordinates ([0.3, 0.3] vs [0.7, 0.4]) produce different centering offsets.
    expect(t0).not.toBe(t1);

    // Panning one tile moves all tiles together when sync is enabled.
    compare.panBy(list[0].id, 40, -25);
    fixture.detectChanges();
    expect(compare.panOf(list[0].id)).toEqual({ x: 40, y: -25 });
    expect(compare.panOf(list[1].id)).toEqual({ x: 40, y: -25 });

    // Unsyncing isolates pan per tile.
    compare.toggleSync();
    compare.panBy(list[0].id, 15, 10);
    expect(compare.panOf(list[0].id)).toEqual({ x: 15, y: 10 });
    expect(compare.panOf(list[1].id)).toEqual({ x: 0, y: 0 });
  });

  it('rates and rejects the focused tile directly via tagging actions, removes losers and opens winner', async () => {
    const { list, fixture, actions, compare, store, viewer } = await mount(3, [
      'id-IMG_0001.jpg',
      'id-IMG_0002.jpg',
      'id-IMG_0003.jpg',
    ]);

    // Move focus to tile 1 via keyboard and rate 5 stars + reject via global tagging actions.
    fixture.nativeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    fixture.detectChanges();
    expect(compare.activePhotoId()).toBe(list[1].id);

    actions.run('tag.rating.5');
    actions.run('tag.rejected');
    await Promise.resolve();
    expect(store.tagsOf(list[1].id).rating).toBe(5);
    expect(store.tagsOf(list[1].id).rejected).toBe(true);
    expect(store.tagsOf(list[0].id).rating).toBe(0);

    // Remove tile 1 and tile 2, leaving tile 0 as winner, then press Enter to open in Viewer.
    compare.remove(list[1].id);
    compare.remove(list[2].id);
    fixture.detectChanges();
    expect(compare.photoIds()).toEqual([list[0].id]);
    expect(fixture.nativeElement.querySelector('.winner-pill')).not.toBeNull();

    fixture.nativeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    fixture.detectChanges();
    expect(compare.open()).toBe(false);
    expect(viewer.open()).toBe(true);
    expect(viewer.photo()?.id).toBe(list[0].id);
  });

  it('closes cleanly on Esc via app.escape before touching viewer or selection', async () => {
    const { actions, compare, viewer } = await mount(2);
    viewer.show('id-IMG_0001.jpg');
    expect(compare.open()).toBe(true);
    expect(viewer.open()).toBe(true);

    actions.run('app.escape');
    expect(compare.open()).toBe(false);
    expect(viewer.open()).toBe(true);
  });
});
