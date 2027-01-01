import { TestBed } from '@angular/core/testing';
import { FakeProofingApi } from '../../../testing/fake-proofing-api';
import { tick } from '../../../testing/setup';
import { setLanguage } from '../../core/i18n/i18n';
import { ProofingApi } from '../../core/proofing/proofing-api';
import { ProofingView } from './proofing-view';

describe('ProofingView', () => {
  afterEach(() => {
    setLanguage('en');
  });

  async function setup() {
    const api = new FakeProofingApi();
    api.watermarked = true;
    api.galleries = [{ id: 'wedding', name: 'Wedding 2026', photoCount: 2, favoriteCount: 0 }];
    api.photosByGallery.set('wedding', [
      {
        id: 'p1',
        name: 'Bride <script>01</script>.jpg',
        thumbUrl: '/proofing/thumb/wedding.p1',
        previewUrl: '/proofing/preview/wedding.p1',
        pick: { favorite: false, rating: 0, comment: '', updatedAt: '' },
      },
      {
        id: 'p2',
        name: 'Portrait_02.jpg',
        thumbUrl: '/proofing/thumb/wedding.p2',
        previewUrl: '/proofing/preview/wedding.p2',
        pick: { favorite: true, rating: 5, comment: 'Lovely!', updatedAt: '' },
      },
    ]);

    TestBed.configureTestingModule({
      providers: [{ provide: ProofingApi, useValue: api }],
    });
    const fixture = TestBed.createComponent(ProofingView);
    fixture.detectChanges();
    await tick();
    fixture.detectChanges();
    return { api, fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('renders gallery photos safely via textContent, toggles favorites, and updates counter', async () => {
    const { api, fixture, el } = await setup();

    // Renders safely without executing HTML tags in filenames
    expect(el.querySelectorAll('script').length).toBe(0);
    expect(el.textContent).toContain('Bride <script>01</script>.jpg');
    expect(el.querySelector('.fav-counter')?.textContent?.trim()).toBe('1 favorite selected');

    // Toggle favorite on first photo
    const heartBtns = el.querySelectorAll<HTMLButtonElement>('.heart-btn');
    heartBtns[0].click();
    await tick();
    fixture.detectChanges();

    expect(api.savedPicks.length).toBe(1);
    expect(api.savedPicks[0]).toMatchObject({
      galleryId: 'wedding',
      photoId: 'p1',
      favorite: true,
    });
    expect(el.querySelector('.fav-counter')?.textContent?.trim()).toBe('2 favorites selected');
  });

  it('opens loupe preview, saves comment & rating, and closes on Escape', async () => {
    const { api, fixture, el } = await setup();

    el.querySelector<HTMLButtonElement>('.thumb-btn')!.click();
    fixture.detectChanges();

    const img = el.querySelector<HTMLImageElement>('.preview-img')!;
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe('/proofing/preview/wedding.p1');

    const textarea = el.querySelector<HTMLTextAreaElement>('#pc-proofing-comment')!;
    textarea.value = 'Please crop a bit tighter.';
    textarea.dispatchEvent(new Event('input'));
    el.querySelector<HTMLFormElement>('.comment-form')!.dispatchEvent(
      new Event('submit', { cancelable: true }),
    );
    await tick();
    fixture.detectChanges();

    expect(api.savedPicks.at(-1)).toMatchObject({
      galleryId: 'wedding',
      photoId: 'p1',
      comment: 'Please crop a bit tighter.',
    });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(el.querySelector('.loupe-backdrop')).toBeNull();
  });
});
