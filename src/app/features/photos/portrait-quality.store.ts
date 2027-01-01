import { computed, inject, Injectable, signal } from '@angular/core';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import { PhotoQualityReport } from '../../core/sidecar/sidecar.models';
import { NoticeService } from '../../shared/notices';

/** Number of photos sent per backend quality-analysis batch (`012` §2.2). */
const QUALITY_BATCH_SIZE = 20;

/**
 * On-demand portrait eye sharpness & blink quality store (`A79`, `E47`).
 *
 * Keeps `PhotoQualityReport`s in a side Map beside `PhotoEntry` so grid tiles retain object
 * identity (`A30`). Never runs automatically on folder open (`A62`).
 */
@Injectable({ providedIn: 'root' })
export class PortraitQualityStore {
  private readonly api = inject(SidecarApi);
  private readonly notices = inject(NoticeService);

  private readonly reports = new Map<string, PhotoQualityReport>();
  private readonly version = signal(0);
  /** Reactive bump whenever quality reports are added or cleared. */
  readonly reportsRead = this.version.asReadonly();

  readonly analyzing = signal(false);
  readonly progress = signal<{ done: number; total: number } | null>(null);
  /** Filter chip: hides photos where at least one detected face has closed eyes (`E47`). */
  readonly openEyesOnly = signal(false);
  /** Highlight / sort toggle: prioritizes photos with the sharpest detected eyes (`E47`). */
  readonly sortBySharpness = signal(false);

  readonly hasReports = computed(() => {
    this.version();
    return this.reports.size > 0;
  });

  readonly analyzedCount = computed(() => {
    this.version();
    return this.reports.size;
  });

  /** Photo id with the highest open-eye sharpness among analyzed portraits. */
  readonly sharpestPhotoId = computed<string | null>(() => {
    this.version();
    let bestId: string | null = null;
    let bestScore = 0;
    for (const [id, report] of this.reports) {
      if (report.faceCount === 0 || report.anyClosed) continue;
      if (report.bestSharpness > bestScore) {
        bestScore = report.bestSharpness;
        bestId = id;
      }
    }
    return bestId;
  });

  private activeRun: AbortController | null = null;
  private scanKey: string | null = null;

  /** Quality report for `photoId`, if already analyzed; reactive. */
  reportOf(photoId: string): PhotoQualityReport | undefined {
    this.version();
    return this.reports.get(photoId);
  }

  /** Clears all cached reports and quality filters (called when changing folders). */
  reset(): void {
    this.cancel();
    const hadReports = this.reports.size > 0;
    this.reports.clear();
    this.scanKey = null;
    this.openEyesOnly.set(false);
    this.sortBySharpness.set(false);
    if (hadReports) this.version.update((v) => v + 1);
  }

  clearFilters(): void {
    this.openEyesOnly.set(false);
    this.sortBySharpness.set(false);
  }

  toggleOpenEyesOnly(): void {
    this.openEyesOnly.update((v) => !v);
  }

  toggleSortBySharpness(): void {
    this.sortBySharpness.update((v) => !v);
  }

  cancel(): void {
    this.activeRun?.abort();
    this.activeRun = null;
    this.analyzing.set(false);
    this.progress.set(null);
  }

  /** Analyzes a single photo on demand (used by `Shift+z`, `Shift+f`, and Compare view). */
  async ensurePhoto(scanId: string, photoId: string): Promise<PhotoQualityReport | null> {
    if (this.scanKey !== scanId) {
      this.reports.clear();
      this.scanKey = scanId;
      this.version.update((v) => v + 1);
    }
    const cached = this.reports.get(photoId);
    if (cached) return cached;
    try {
      const resp = await this.api.analyzePortraitQuality({ scanId, photoIds: [photoId] });
      if (this.scanKey !== scanId) return null;
      for (const item of resp.items) {
        this.reports.set(item.photoId, item);
      }
      if (resp.items.length > 0) this.version.update((v) => v + 1);
      return this.reports.get(photoId) ?? null;
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
      return null;
    }
  }

  /**
   * Analyzes `photoIds` in batches of 20 with progress & cancellation (`012` §2.2).
   * Skips photos already cached for the same `scanId`.
   */
  async analyzeBatch(scanId: string, photoIds: readonly string[]): Promise<number> {
    if (photoIds.length === 0) return 0;
    this.cancel();
    if (this.scanKey !== scanId) {
      this.reports.clear();
      this.scanKey = scanId;
      this.version.update((v) => v + 1);
    }
    const missing = [...new Set(photoIds)].filter((id) => !this.reports.has(id));
    if (missing.length === 0) return this.reports.size;

    const controller = new AbortController();
    this.activeRun = controller;
    this.analyzing.set(true);
    this.progress.set({ done: 0, total: missing.length });

    let done = 0;
    try {
      for (let i = 0; i < missing.length; i += QUALITY_BATCH_SIZE) {
        if (controller.signal.aborted) break;
        const chunk = missing.slice(i, i + QUALITY_BATCH_SIZE);
        const resp = await this.api.analyzePortraitQuality({ scanId, photoIds: chunk });
        if (controller.signal.aborted || this.scanKey !== scanId) break;
        for (const item of resp.items) {
          this.reports.set(item.photoId, item);
        }
        done += chunk.length;
        this.progress.set({ done: Math.min(done, missing.length), total: missing.length });
        this.version.update((v) => v + 1);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        this.notices.show(describeFsError(toFsError(e)), 'error');
      }
    } finally {
      if (this.activeRun === controller) {
        this.activeRun = null;
        this.analyzing.set(false);
        this.progress.set(null);
      }
    }
    return done;
  }
}
