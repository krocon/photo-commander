import { TestBed } from '@angular/core/testing';
import { catalogProblems } from '../../../testing/catalog-check';
import { FakeSettingsApi } from '../../../testing/fake-settings-api';
import { fakes, openWith, tick } from '../../../testing/setup';
import { photos } from '../../../testing/fixtures';
import { Host } from '../../core/backend/host';
import { SCHEMA, SETTING_KEYS, SettingKey } from '../../core/settings/settings.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { ViewActions } from '../shell/view-actions';
import { SettingsDialog } from './settings-dialog';
import { NOT_SHOWN, scopeOf, SECTION_KEYS, SECTIONS } from './settings-rows';

describe('settings rows', () => {
  it('show every key of the schema once, or say that it is a state of the view', () => {
    const shown = SECTIONS.flatMap((s): readonly SettingKey[] => SECTION_KEYS[s]);
    expect([...shown, ...NOT_SHOWN].sort()).toEqual([...SETTING_KEYS].sort());
  });

  it('never mix the settings of the browser and the server in a section', () => {
    for (const s of SECTIONS) {
      for (const key of SECTION_KEYS[s]) expect(SCHEMA[key].scope, key).toBe(scopeOf(s));
    }
  });
});

describe('SettingsDialog', () => {
  const mounted: HTMLElement[] = [];
  afterEach(() => mounted.splice(0).forEach((el) => el.remove()));

  async function render(host: Host = 'desktop', prepare?: (api: FakeSettingsApi) => void) {
    const api = fakes({ host });
    api.settings.usage = {
      thumbFiles: 1234,
      thumbBytes: 3 * 1024 ** 3,
      previewFiles: 2,
      previewBytes: 1536,
    };
    prepare?.(api.settings);
    const store = TestBed.inject(SettingsStore);
    await store.init();
    const dialogs = TestBed.inject(DialogService);
    dialogs.show('settings');
    const fixture = TestBed.createComponent(SettingsDialog);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    mounted.push(el);
    const update = async () => {
      await tick();
      await fixture.whenStable();
    };
    await update();
    const field = <T extends HTMLElement = HTMLInputElement>(key: string) =>
      el.querySelector<T>(`[id="pc-set-${key}"]`)!;
    const button = (name: string) =>
      [...el.querySelectorAll('button')].find(
        (b) => (b.getAttribute('aria-label') ?? b.textContent!).trim() === name,
      )!;
    const type = (key: string, value: string) => {
      field(key).value = value;
      field(key).dispatchEvent(new Event('input'));
    };
    const status = () => el.querySelector('.footer-status')!.textContent!.trim();
    const search = () => el.querySelector<HTMLInputElement>('.search-input')!;
    const tab = (label: string) =>
      [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (b) => b.textContent?.trim() === label,
      )!;
    const alerts = () => [...el.querySelectorAll('[role=alert]')].map((a) => a.textContent!.trim());
    return {
      ...api,
      api: api.settings,
      store,
      dialogs,
      el,
      update,
      field,
      button,
      type,
      status,
      search,
      tab,
      alerts,
    };
  }

  it('has a named field with the current value for every setting it shows', async () => {
    const { el, field } = await render('desktop', (api) => {
      api.stored = { 'grid.tileWidth': 300, 'viewer.interval': '10', 'grid.names': false };
    });
    for (const key of SECTIONS.flatMap((s): readonly SettingKey[] => SECTION_KEYS[s])) {
      expect(field(key), key).not.toBeNull();
      expect(el.querySelector(`label[for="pc-set-${key}"]`)?.textContent, key).toBeTruthy();
      for (const id of field(key).getAttribute('aria-describedby')?.split(' ') ?? []) {
        expect(document.getElementById(id), id).not.toBeNull();
      }
    }
    expect(field('grid.tileWidth').value).toBe('300');
    expect(field('grid.tileWidth').getAttribute('aria-valuetext')).toBe('300 px');
    expect(field('viewer.interval').value).toBe('10');
    expect(field('grid.names').checked).toBe(false);
    expect(field('cache.thumbsGiB').value).toBe('2');
    expect(document.activeElement).toBe(el.querySelector('.search-input'));
  });

  it('switches categories via the left sidebar and supports keyboard navigation', async () => {
    const { el, tab, update } = await render();
    const section = (id: string) =>
      el.querySelector<HTMLElement>(`section[aria-labelledby="pc-set-${id}"]`)!;

    // General is visible initially; other categories are hidden
    expect(tab('General').getAttribute('aria-selected')).toBe('true');
    expect(section('general').hidden).toBe(false);
    expect(section('grid').hidden).toBe(true);

    // Click Grid in the sidebar
    tab('Grid').click();
    await update();
    expect(tab('Grid').getAttribute('aria-selected')).toBe('true');
    expect(section('general').hidden).toBe(true);
    expect(section('grid').hidden).toBe(false);

    // ArrowDown moves to Tagging
    tab('Grid').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await update();
    expect(tab('Tagging').getAttribute('aria-selected')).toBe('true');
    expect(section('tagging').hidden).toBe(false);

    // Data & backup category hosts export/import and read-only promise
    tab('Data & backup').click();
    await update();
    expect(el.querySelector<HTMLElement>('.data-panel')!.hidden).toBe(false);
    expect(section('tagging').hidden).toBe(true);
  });

  it('filters settings live across all categories and clears search on first Escape', async () => {
    const { el, search, dialogs, update } = await render();
    const section = (id: string) =>
      el.querySelector<HTMLElement>(`section[aria-labelledby="pc-set-${id}"]`)!;

    // Search for "tile" -> surfaces matching rows in Grid even while General was selected
    search().value = 'tile';
    search().dispatchEvent(new Event('input'));
    await update();
    expect(section('grid').hidden).toBe(false);
    expect(section('general').hidden).toBe(true);
    expect(el.querySelector<HTMLElement>('.row:has(#pc-set-grid\\.tileWidth)')?.hidden).toBe(false);
    expect(el.querySelector<HTMLElement>('.row:has(#pc-set-grid\\.names)')?.hidden).toBe(true);

    // No matches shows empty state
    search().value = 'zzzz-does-not-exist';
    search().dispatchEvent(new Event('input'));
    await update();
    expect(el.querySelector('.search-summary')?.textContent).toContain('No settings match');
    expect(el.querySelector('.empty-search')).not.toBeNull();

    // First Escape in search clears query without closing modal
    search().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await update();
    expect(search().value).toBe('');
    expect(dialogs.open()).toBe('settings');
    expect(section('general').hidden).toBe(false);
  });

  it('applies every change at once, the language to itself', async () => {
    const { store, field, update, el, type } = await render();
    field('grid.names').click();
    expect(store.get('grid.names')).toBe(false);
    type('grid.tileWidth', '260');
    expect(store.get('grid.tileWidth')).toBe(260);
    const language = field<HTMLSelectElement>('general.language');
    expect([...language.options].map((o) => [o.text.trim(), o.lang])).toEqual([
      ['Like the system', ''],
      ['English', 'en'],
      ['Deutsch', 'de'],
    ]);
    language.value = 'de';
    language.dispatchEvent(new Event('change'));
    await update();
    expect(el.querySelector('h2')?.textContent).toBe('Einstellungen');
  });

  it('takes no number out of range', async () => {
    const { store, field, type } = await render();
    const limit = field('cache.thumbsGiB');
    for (const bad of ['0', '101', '1.5', '']) {
      type('cache.thumbsGiB', bad);
      expect(limit.getAttribute('aria-invalid'), bad).toBe('true');
      expect(store.get('cache.thumbsGiB'), bad).toBe(2);
    }
    limit.dispatchEvent(new Event('blur'));
    expect([limit.value, limit.getAttribute('aria-invalid')]).toEqual(['2', 'false']);
    type('cache.thumbsGiB', '20');
    expect(store.get('cache.thumbsGiB')).toBe(20);
  });

  it('reads the folder again when the subfolders are switched', async () => {
    const { photos: photosApi, field, store, button, update } = await render();
    await openWith(photosApi, photos(2));
    field('library.recursive').click();
    await update();
    expect(store.get('library.recursive')).toBe(true);
    expect(photosApi.calls.at(-1)).toBe('open /photos recursive');
    button('Reset “Folders”').click();
    await update();
    expect(store.get('library.recursive')).toBe(false);
    expect(photosApi.calls.at(-1)).toBe('open /photos');
  });

  it('resets one section and leaves the others', async () => {
    const { store, button, tab, update, status } = await render('desktop', (api) => {
      api.stored = { 'grid.names': false, 'grid.fit': 'cover', 'appearance.theme': 'light' };
    });
    tab('Grid').click();
    await update();
    const reset = button('Reset “Grid”');
    expect(button('Reset “Cache”').getAttribute('aria-disabled')).toBe('true');
    expect(reset.getAttribute('aria-disabled')).toBeNull();
    reset.focus();
    reset.click();
    await update();
    expect(store.values()).toMatchObject({
      'grid.names': true,
      'grid.fit': 'contain',
      'appearance.theme': 'light',
    });
    expect(reset.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(reset);
    expect(status()).toBe('“Grid” is back to the defaults.');
  });

  it('says in a browser what stays there and what belongs to the server', async () => {
    const notes = (el: HTMLElement) =>
      [...el.querySelectorAll('.head .hint')].map((n) => n.textContent);
    expect(notes((await render()).el)).toEqual([]);
    TestBed.resetTestingModule();
    expect(notes((await render('web')).el)).toEqual([
      ...Array(6).fill('Kept in this browser only.'),
      'Kept on the server, for all browsers.',
    ]);
  });

  describe('cache', () => {
    it('shows what is used and clears one kind after a question', async () => {
      const { el, api, button, tab, update, status } = await render();
      tab('Cache').click();
      await update();
      expect(el.textContent).toContain('Thumbnails: 1,234 files, 3 GB');
      expect(el.textContent).toContain('Previews: 2 files, 1.5 KB');
      button('Clear thumbnails').click();
      await update();
      expect(api.calls.filter((c) => c.startsWith('clear'))).toEqual([]);
      expect(document.activeElement).toBe(button('Delete'));
      button('Delete').click();
      await update();
      expect(api.calls.filter((c) => c.startsWith('clear'))).toEqual(['clear thumbs']);
      expect(el.textContent).toContain('Thumbnails: 0 files, 0 B');
      expect(el.textContent).toContain('Previews: 2 files, 1.5 KB');
      expect(status()).toBe('The cache was cleared.');
      expect(document.activeElement).toBe(button('Clear thumbnails'));
    });

    it('Esc and Cancel take the question back, the dialog stays', async () => {
      const { api, button, tab, update, dialogs } = await render();
      tab('Cache').click();
      await update();
      button('Clear previews').click();
      await update();
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      await update();
      expect(dialogs.open()).toBe('settings');
      expect(document.activeElement).toBe(button('Clear previews'));
      button('Clear previews').click();
      await update();
      button('Cancel').click();
      await update();
      expect(button('Delete')).toBeUndefined();
      expect(api.calls.some((c) => c.startsWith('clear'))).toBe(false);
    });

    it('says when it cannot be cleared or measured', async () => {
      const { api, button, update, alerts, el } = await render();
      api.failClear = { code: 'io', message: 'x' };
      button('Clear thumbnails').click();
      await update();
      button('Delete').click();
      await update();
      expect(alerts()).toEqual([
        'The cache could not be cleared. The disk may be full or write-protected.',
      ]);
      expect(el.textContent).toContain('1,234 files');

      TestBed.resetTestingModule();
      const second = await render('desktop', (a) => {
        a.cacheUsage = () => Promise.reject({ code: 'backend_unavailable', message: '' });
      });
      expect(second.alerts()).toEqual([
        'The size of the cache could not be determined. No connection to Photo Commander.',
      ]);
      expect(second.el.textContent).not.toContain('Measuring');
    });
  });

  it('exports and imports through the actions of the app', async () => {
    const { api, button, update, dialogs } = await render();
    TestBed.inject(ViewActions).register();
    button('Export settings…').click();
    await update();
    expect(api.calls.at(-1)).toMatch(/^export photo-commander-settings-\d{4}-\d\d-\d\d\.json$/);
    expect(dialogs.open()).toBe('settings');
    button('Import settings…').click();
    expect(dialogs.open()).toBe('importSettings');
  });

  it('explains every problem with the file until it is dismissed', async () => {
    const { el, button, update, store, api } = await render('desktop', (a) => {
      a.loadWarnings = [
        { code: 'broken', key: null, file: 'settings.json.bad' },
        { code: 'unreadable', key: null, file: null },
        { code: 'newer_version', key: null, file: null },
        { code: 'invalid_value', key: 'grid.tileWidth', file: null },
        { code: 'unknown_dropped', key: 'x.y', file: null },
        { code: 'something_new', key: null, file: null },
      ];
    });
    const texts = () => [...el.querySelectorAll('.problems p')].map((p) => p.textContent!);
    expect(texts()).toHaveLength(6);
    expect(new Set(texts()).size).toBe(6);
    expect(texts()[0]).toContain('settings.json.bad');
    expect(texts()[3]).toContain('Tile size');
    expect(texts().join()).not.toMatch(/undefined|null|_/);
    button('OK').click();
    await update();
    expect(texts()).toEqual([]);
    expect(document.activeElement).toBe(el.querySelector('.search-input'));

    api.failSave = { code: 'permission_denied', message: 'x' };
    store.set('grid.names', false);
    await store.flush();
    await update();
    expect(texts()).toEqual([
      'The settings could not be saved. The app has no permission to write into its own folder.',
    ]);
  });

  it('promises not to touch the photos', async () => {
    expect((await render()).el.textContent).toContain(
      'Photo Commander never changes or deletes your original photos.',
    );
    expect(catalogProblems()).toEqual([]);
  });
});
