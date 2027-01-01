import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { language, setLanguage } from '../../core/i18n/i18n';
import {
  ProofingApi,
  ProofingGallerySummary,
  ProofingPhotoItem,
} from '../../core/proofing/proofing-api';
import { Icon } from '../../shared/icon';
import { PROOFING_TEXTS } from './proofing-texts';

export const MAX_PROOFING_COMMENT = 500;
const STAR_VALUES = [1, 2, 3, 4, 5] as const;

/**
 * Hardened mobile-friendly client proofing gallery (`A88`):
 * - Responsive photo grid + full-screen loupe over `<= 1600 px` previews.
 * - Favorite heart toggle, 0–5 star rating and `<= 500`-char comment saved atomically under
 *   `<config>/proofing/<galleryId>.json` (zero writes to `/photos`, no original downloads).
 * - All filenames & comments are rendered strictly via Angular interpolation (`textContent`).
 */
@Component({
  selector: 'app-proofing-view',
  imports: [Icon],
  templateUrl: './proofing-view.html',
  styleUrl: './proofing-view.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:keydown)': 'onKeyDown($event)',
  },
})
export class ProofingView {
  private readonly api = inject(ProofingApi);
  private readonly doc = inject(DOCUMENT);

  protected readonly t = PROOFING_TEXTS;
  protected readonly stars = STAR_VALUES;
  protected readonly maxComment = MAX_PROOFING_COMMENT;
  protected readonly lang = language;

  protected readonly galleries = signal<readonly ProofingGallerySummary[]>([]);
  protected readonly watermarked = signal(false);
  protected readonly activeGalleryId = signal<string | null>(null);
  protected readonly photos = signal<readonly ProofingPhotoItem[]>([]);
  protected readonly favoritesOnly = signal(false);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly saveStatus = signal<'idle' | 'saving' | 'saved' | 'error'>('idle');

  /** Active photo ID opened in the full-screen preview loupe, or `null` in grid mode. */
  protected readonly openPhotoId = signal<string | null>(null);
  protected readonly commentDraft = signal('');
  protected readonly theme = signal<'dark' | 'light'>('dark');

  protected readonly favoriteCount = computed(
    () => this.photos().filter((p) => p.pick.favorite).length,
  );

  protected readonly visiblePhotos = computed(() => {
    const all = this.photos();
    return this.favoritesOnly() ? all.filter((p) => p.pick.favorite) : all;
  });

  protected readonly openPhotoIndex = computed(() => {
    const id = this.openPhotoId();
    if (!id) return -1;
    return this.visiblePhotos().findIndex((p) => p.id === id);
  });

  protected readonly openPhoto = computed<ProofingPhotoItem | null>(() => {
    const idx = this.openPhotoIndex();
    return idx >= 0 ? this.visiblePhotos()[idx] : null;
  });

  constructor() {
    const initialTheme = this.doc.documentElement.dataset['theme'] === 'light' ? 'light' : 'dark';
    this.theme.set(initialTheme);
    effect(() => {
      const current = this.openPhoto();
      this.commentDraft.set(current?.pick.comment ?? '');
      this.saveStatus.set('idle');
    });
    void this.init();
  }

  private async init(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const res = await this.api.listGalleries();
      this.galleries.set(res.galleries);
      this.watermarked.set(res.watermarked);
      const first = res.galleries[0]?.id ?? null;
      if (first) {
        await this.selectGallery(first);
      } else {
        this.activeGalleryId.set(null);
        this.photos.set([]);
      }
    } catch {
      this.error.set(this.t.loadError);
    } finally {
      this.loading.set(false);
    }
  }

  protected async selectGallery(galleryId: string): Promise<void> {
    this.activeGalleryId.set(galleryId);
    this.openPhotoId.set(null);
    this.loading.set(true);
    this.error.set(null);
    try {
      const res = await this.api.listPhotos(galleryId);
      this.photos.set(res.photos);
    } catch {
      this.error.set(this.t.loadError);
    } finally {
      this.loading.set(false);
    }
  }

  protected onGalleryChange(event: Event): void {
    const id = (event.target as HTMLSelectElement).value;
    if (id) void this.selectGallery(id);
  }

  protected toggleTheme(): void {
    const next = this.theme() === 'dark' ? 'light' : 'dark';
    this.theme.set(next);
    this.doc.documentElement.dataset['theme'] = next;
  }

  protected toggleLanguage(): void {
    setLanguage(this.lang() === 'de' ? 'en' : 'de');
  }

  protected openLoupe(photo: ProofingPhotoItem): void {
    this.openPhotoId.set(photo.id);
  }

  protected closeLoupe(): void {
    this.openPhotoId.set(null);
  }

  protected stepLoupe(delta: -1 | 1): void {
    const list = this.visiblePhotos();
    const idx = this.openPhotoIndex();
    if (idx < 0 || list.length === 0) return;
    const nextIdx = (idx + delta + list.length) % list.length;
    this.openPhotoId.set(list[nextIdx].id);
  }

  protected async toggleFavorite(photo: ProofingPhotoItem, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.persistPick(photo, { favorite: !photo.pick.favorite });
  }

  protected async setRating(photo: ProofingPhotoItem, rating: number): Promise<void> {
    const nextRating = photo.pick.rating === rating ? 0 : rating;
    await this.persistPick(photo, { rating: nextRating });
  }

  protected onCommentInput(event: Event): void {
    this.commentDraft.set((event.target as HTMLTextAreaElement).value);
    if (this.saveStatus() === 'saved' || this.saveStatus() === 'error') {
      this.saveStatus.set('idle');
    }
  }

  protected async saveComment(event: Event): Promise<void> {
    event.preventDefault();
    const photo = this.openPhoto();
    if (!photo) return;
    await this.persistPick(photo, { comment: this.commentDraft() });
  }

  protected onKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const photo = this.openPhoto();
    if (!photo) return;
    const target = event.target as HTMLElement | null;
    const typing = target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT';
    if (event.key === 'Escape') {
      event.preventDefault();
      this.closeLoupe();
      return;
    }
    if (typing) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      this.stepLoupe(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      this.stepLoupe(1);
    }
  }

  private async persistPick(
    photo: ProofingPhotoItem,
    patch: Partial<{ favorite: boolean; rating: number; comment: string }>,
  ): Promise<void> {
    const galleryId = this.activeGalleryId();
    if (!galleryId) return;
    const nextFavorite = patch.favorite ?? photo.pick.favorite;
    const nextRating = patch.rating ?? photo.pick.rating;
    const nextComment = (patch.comment ?? photo.pick.comment).slice(0, MAX_PROOFING_COMMENT);
    this.saveStatus.set('saving');
    try {
      const res = await this.api.savePick({
        galleryId,
        photoId: photo.id,
        favorite: nextFavorite,
        rating: nextRating,
        comment: nextComment,
      });
      this.photos.update((list) =>
        list.map((item) => (item.id === photo.id ? { ...item, pick: res.pick } : item)),
      );
      const favCount = this.photos().filter((p) => p.pick.favorite).length;
      this.galleries.update((list) =>
        list.map((g) => (g.id === galleryId ? { ...g, favoriteCount: favCount } : g)),
      );
      this.saveStatus.set('saved');
    } catch {
      this.saveStatus.set('error');
    }
  }
}
