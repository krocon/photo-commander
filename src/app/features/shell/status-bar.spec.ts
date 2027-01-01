import { TestBed } from '@angular/core/testing';
import { fakes, openWith, tick } from '../../../testing/setup';
import { photo, photoInfo, photos, stats } from '../../../testing/fixtures';
import { setLanguage } from '../../core/i18n/i18n';
import { SettingsStore } from '../../core/settings/settings.store';
import { NoticeService } from '../../shared/notices';
import { INFO_DELAY_MS } from '../inspector/photo-info.store';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { SAY_HITS_MS, StatusBar } from './status-bar';
import { ViewActions } from './view-actions';

async function setup() {
  const api = fakes();
  TestBed.inject(ViewActions).register();
  const store = TestBed.inject(PhotosStore);
  const settings = TestBed.inject(SettingsStore);
  const fixture = TestBed.createComponent(StatusBar);
  const el = fixture.nativeElement as HTMLElement;
  await fixture.whenStable();
  const text = async (selector: string) => {
    await fixture.whenStable();
    return el.querySelector(selector)?.textContent?.trim() ?? null;
  };
  return { api, store, settings, fixture, el, text };
}

describe('StatusBar', () => {
  it('names the photo with its place, dimensions as soon as they are known, and size', async () => {
    const { api, store, text } = await setup();
    const list = [photo('a.jpg'), photo('b.jpg', { rel: 'Bergtour/b.jpg', size: 5_033_165 })];
    api.photos.infos.set('id-b.jpg', photoInfo({ width: 3840, height: 2533 }));
    await openWith(api.photos, list);
    store.setCursor('id-b.jpg');
    expect(await text('.item')).toBe('[2/2] Bergtour/b.jpg · 4.8 MB');
    await tick(INFO_DELAY_MS + 30);
    expect(await text('.item')).toBe('[2/2] Bergtour/b.jpg · 3840 × 2533 · 4.8 MB');
    setLanguage('de');
    expect(await text('.item')).toBe('[2/2] Bergtour/b.jpg · 3840 × 2533 · 4,8 MB');
  });

  it('names a folder tile with the number of its photos, if known', async () => {
    const { api, store, text } = await setup();
    await openWith(api.photos, photos(2), '/photos/2025');
    await tick();
    store.setCursor('/photos/2025/Bergtour');
    expect(await text('.item')).toBe('Bergtour · 38 photos');
    store.setCursor('/photos/2025/Reise');
    expect(await text('.item')).toBe('Reise');
  });

  it('shows the hits of a search and says them once the typing is over', async () => {
    const { api, store, text } = await setup();
    const say = vi.spyOn(TestBed.inject(NoticeService), 'say');
    await openWith(api.photos, photos(12));
    expect(await text('.hits')).toBeNull();
    say.mockClear();
    store.query.set('0');
    expect(await text('.hits')).toBe('12 of 12 photos');
    store.query.set('0012');
    expect(await text('.hits')).toBe('1 of 12 photos');
    expect(say).not.toHaveBeenCalled();
    await tick(SAY_HITS_MS + 30);
    expect(say.mock.calls).toEqual([['1 of 12 photos']]);
    store.clearFilter();
    await text('.hits');
    await tick(SAY_HITS_MS + 30);
    expect(say).toHaveBeenLastCalledWith('12 photos');
    // Tag filter changes also update hits and announce them
    say.mockClear();
    store.minRating.set(4);
    expect(await text('.hits')).toBe('0 of 12 photos');
    await tick(SAY_HITS_MS + 30);
    expect(say).toHaveBeenLastCalledWith('0 of 12 photos');
  });

  it('shows how far the scan is, says its end and the folders it could not read', async () => {
    const { api, text } = await setup();
    const notices = TestBed.inject(NoticeService);
    await TestBed.inject(LibraryStore).open('/photos');
    expect(await text('.work')).toBe('Reading …');
    api.photos.last.emit({ kind: 'progress', photos: 1234, dirs: 5 });
    expect(await text('.work')).toBe('Reading … 1,234 photos');
    expect(notices.spoken()).toBe('');
    api.photos.last.emit({ kind: 'batch', photos: photos(3) });
    api.photos.last.emit({ kind: 'done', scannedAt: 0, stats: stats({ unreadableDirs: 2 }) });
    expect(await text('.work')).toBeNull();
    expect(await text('.warning')).toBe('2 subfolders could not be read.');
    expect(notices.spoken()).toBe('photos: 3 photos. 2 subfolders could not be read.');
  });

  it('shows how many photos are read when sorting by date taken', async () => {
    const { api, settings, text } = await setup();
    await openWith(api.photos, photos(3));
    settings.set('library.sort', 'taken');
    await text('.work');
    api.photos.metaRuns[0].emit({ kind: 'progress', done: 1, total: 3 });
    expect(await text('.work')).toBe('Reading photo data … 1 of 3');
    api.photos.metaRuns[0].emit({ kind: 'done', cancelled: false });
    expect(await text('.work')).toBeNull();
  });

  it('changes the look of the tiles', async () => {
    const { el, settings, fixture } = await setup();
    const [fit, fill] = [...el.querySelectorAll<HTMLElement>('.segmented button')];
    expect(fit.getAttribute('aria-pressed')).toBe('true');
    fit.click();
    expect(settings.get('grid.fit')).toBe('contain');
    fill.click();
    await fixture.whenStable();
    expect(settings.get('grid.fit')).toBe('cover');
    expect(fill.getAttribute('aria-pressed')).toBe('true');

    const slider = el.querySelector('input')!;
    expect([slider.min, slider.max, slider.value]).toEqual(['120', '480', '220']);
    slider.value = '300';
    slider.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(settings.get('grid.tileWidth')).toBe(300);
    expect(el.querySelector('.px')?.textContent).toBe('300 px');
    expect(slider.getAttribute('aria-valuetext')).toBe('300 px');
  });

  it('chooses between fitted tiles, filled tiles and justified rows', async () => {
    const { settings, fixture, el } = await setup();
    const buttons = () => [...el.querySelectorAll<HTMLButtonElement>('.segmented button')];
    const pressed = () => buttons().map((b) => b.getAttribute('aria-pressed') === 'true');
    const click = async (i: number) => {
      buttons()[i].click();
      await fixture.whenStable();
    };
    expect(pressed()).toEqual([true, false, false]);
    await click(2);
    expect(settings.get('grid.justified')).toBe(true);
    expect(pressed()).toEqual([false, false, true]);
    // leads to the filled tiles at once, not first to the ones before
    await click(1);
    expect(settings.get('grid.justified')).toBe(false);
    expect(settings.get('grid.fit')).toBe('cover');
    expect(pressed()).toEqual([false, true, false]);
    await click(1);
    expect(pressed()).toEqual([false, true, false]);
  });

  it('shows selection count and a Clear selection button when photos are selected (E26)', async () => {
    const { api, el, fixture, text } = await setup();
    const list = photos(12);
    await openWith(api.photos, list);
    const selection = TestBed.inject(SelectionStore);
    expect(await text('.selection-count')).toBeNull();

    selection.selectRange(
      list.map((p) => p.id),
      list[3].id,
      list[0].id,
    );
    expect(await text('.selection-count')).toBe('4 of 12 selected');
    setLanguage('de');
    expect(await text('.selection-count')).toBe('4 von 12 ausgewählt');
    setLanguage('en');
    await fixture.whenStable();

    el.querySelector<HTMLButtonElement>('.clear-selection')!.click();
    await fixture.whenStable();
    expect(selection.count()).toBe(0);
    expect(await text('.selection-count')).toBeNull();
  });
});
