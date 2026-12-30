import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSettingsApi } from '../../../testing/fake-settings-api';
import { Host, HOST } from '../backend/host';
import { language, setLanguage } from '../i18n/i18n';
import { LANGUAGE_CODES } from '../i18n/languages';
import { DEVICE_SETTINGS_KEY, DEVICE_STORE, DeviceStore } from './device-store';
import { SettingsApi } from './settings-api';
import { acceptsValue, DEFAULTS, SCHEMA, SETTING_KEYS } from './settings.models';
import { SAVE_DELAY_MS, SettingsStore } from './settings.store';
// @ts-expect-error – node module in a spec (vitest runs in node)
import { readFileSync } from 'node:fs';

class MapStore implements DeviceStore {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe('settings schema', () => {
  it('has a valid default for every key and the TS keys match the JSON', () => {
    for (const k of SETTING_KEYS) {
      expect(acceptsValue(SCHEMA[k], DEFAULTS[k]), k).toBe(true);
      expect(['device', 'app'], k).toContain(SCHEMA[k].scope);
    }
    const json = JSON.parse(readFileSync('src/app/core/settings/settings-schema.json', 'utf8'));
    expect(Object.keys(json).sort()).toEqual([...SETTING_KEYS].sort());
    expect(DEFAULTS['appearance.theme']).toBe('dark');
    expect(DEFAULTS['grid.tileWidth']).toBe(220);
  });

  it('is the schema Rust compiles in', () => {
    const rust = readFileSync('src-tauri/src/settings-schema.json', 'utf8');
    const ours = readFileSync('src/app/core/settings/settings-schema.json', 'utf8');
    expect(JSON.parse(rust)).toEqual(JSON.parse(ours));
  });

  it('accepts like Rust does', () => {
    expect(acceptsValue(SCHEMA['grid.tileWidth'], 480)).toBe(true);
    expect(acceptsValue(SCHEMA['grid.tileWidth'], 481)).toBe(false);
    expect(acceptsValue(SCHEMA['grid.tileWidth'], 200.5)).toBe(false);
    expect(acceptsValue(SCHEMA['grid.tileWidth'], '220')).toBe(false);
    expect(acceptsValue(SCHEMA['general.language'], 'ja')).toBe(false);
    // every language of the app, in the order of the list
    const spec = SCHEMA['general.language'];
    expect(spec.type === 'enum' && spec.values).toEqual(['system', ...LANGUAGE_CODES]);
    expect(acceptsValue(SCHEMA['viewer.filmstrip'], 1)).toBe(false);
  });
});

describe('SettingsStore', () => {
  let api: FakeSettingsApi;
  let device: MapStore;

  function make(host: Host): SettingsStore {
    TestBed.configureTestingModule({
      providers: [
        { provide: SettingsApi, useValue: api },
        { provide: HOST, useValue: host },
        { provide: DEVICE_STORE, useValue: device },
      ],
    });
    return TestBed.inject(SettingsStore);
  }

  const saves = () => api.calls.filter((c) => c.startsWith('save'));

  beforeEach(() => {
    vi.useFakeTimers();
    api = new FakeSettingsApi();
    device = new MapStore();
  });

  afterEach(() => {
    vi.useRealTimers();
    setLanguage('en');
  });

  it('starts with the defaults and reads the file once', async () => {
    api.stored = { 'general.language': 'de', 'cache.thumbsGiB': 5, 'future.key': 1 };
    const store = make('desktop');
    expect(store.loaded()).toBe(false);
    expect(store.get('cache.thumbsGiB')).toBe(2);
    await Promise.all([store.init(), store.init()]);
    expect(api.calls).toEqual(['load']);
    expect(store.loaded()).toBe(true);
    expect(store.get('cache.thumbsGiB')).toBe(5);
    expect(store.get('viewer.filmstrip')).toBe(false);
    expect(store.isChanged('cache.thumbsGiB')).toBe(true);
    expect(store.isChanged('viewer.filmstrip')).toBe(false);
    expect(language()).toBe('de');
  });

  it('applies a change at once and writes it debounced, defaults are not stored', async () => {
    const store = make('desktop');
    await store.init();
    store.set('viewer.filmstrip', true);
    store.set('cache.previewsGiB', 4);
    expect(store.get('viewer.filmstrip')).toBe(true);
    expect(saves()).toEqual([]);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    expect(saves()).toEqual(['save {"viewer.filmstrip":true,"cache.previewsGiB":4}']);
    store.set('viewer.filmstrip', false);
    await vi.advanceTimersByTimeAsync(SAVE_DELAY_MS);
    expect(saves().at(-1)).toBe('save {"cache.previewsGiB":4}');
  });

  it('sets several values with one write; the others stay', async () => {
    api.stored = { 'cache.thumbsGiB': 5, 'grid.tileWidth': 300, 'future.key': 1 };
    const store = make('desktop');
    await store.init();
    store.setAll({ 'grid.tileWidth': 220, 'grid.names': false, 'grid.fit': 'nonsense' as never });
    await vi.runAllTimersAsync();
    expect(saves()).toEqual(['save {"cache.thumbsGiB":5,"future.key":1,"grid.names":false}']);
  });

  it('refuses values the schema does not take', async () => {
    const store = make('desktop');
    await store.init();
    store.set('grid.tileWidth', 9999);
    store.set('general.language', 'ja' as never);
    await vi.runAllTimersAsync();
    expect(store.get('grid.tileWidth')).toBe(220);
    expect(saves()).toEqual([]);
  });

  it('keeps unknown keys of a newer version when it saves', async () => {
    api.stored = { 'future.key': { a: 1 } };
    const store = make('desktop');
    await store.init();
    store.set('viewer.pinToolbar', true);
    await store.flush();
    expect(api.stored).toEqual({ 'future.key': { a: 1 }, 'viewer.pinToolbar': true });
    store.resetAll();
    await store.flush();
    expect(api.stored).toEqual({ 'future.key': { a: 1 } });
  });

  it('drops invalid values of the file and falls back to the default', async () => {
    api.stored = { 'grid.tileWidth': 9999, 'appearance.theme': 'neon', 'viewer.pinToolbar': true };
    const store = make('desktop');
    await store.init();
    expect(store.get('grid.tileWidth')).toBe(220);
    expect(store.get('appearance.theme')).toBe('dark');
    expect(store.get('viewer.pinToolbar')).toBe(true);
  });

  it('never overwrites a file that could not be read or is newer', async () => {
    api.failLoad = { code: 'io', message: 'EACCES' };
    let store = make('desktop');
    await store.init();
    expect(store.warnings().map((w) => w.code)).toEqual(['unreadable']);
    store.set('viewer.pinToolbar', true);
    expect(store.get('viewer.pinToolbar')).toBe(true);
    await vi.runAllTimersAsync();
    expect(saves()).toEqual([]);

    TestBed.resetTestingModule();
    api = new FakeSettingsApi();
    api.persist = false;
    api.loadWarnings = [{ code: 'newer_version', key: null, file: 'settings.json' }];
    store = make('desktop');
    await store.init();
    store.set('viewer.pinToolbar', true);
    await vi.runAllTimersAsync();
    expect(saves()).toEqual([]);
    expect(store.warnings()[0].code).toBe('newer_version');
  });

  it('a reload drops a save that is still waiting (the file wins)', async () => {
    const store = make('desktop');
    await store.init();
    store.set('cache.previewsGiB', 4);
    api.stored = { 'cache.previewsGiB': 8 };
    await store.load();
    await vi.runAllTimersAsync();
    expect(saves()).toEqual([]);
    expect(store.get('cache.previewsGiB')).toBe(8);
  });

  it('reports a failed save and what Rust dropped', async () => {
    const store = make('desktop');
    await store.init();
    api.failSave = { code: 'permission_denied', message: 'no' };
    store.set('viewer.pinToolbar', true);
    await store.flush();
    expect(store.saveError()?.code).toBe('permission_denied');
    api.failSave = null;
    api.saveWarnings = [{ code: 'invalid_value', key: 'x', file: null }];
    store.set('viewer.pinToolbar', false);
    await store.flush();
    expect(store.saveError()).toBeNull();
    expect(store.warnings().map((w) => w.code)).toEqual(['invalid_value']);
    store.dismissWarnings();
    expect(store.warnings()).toEqual([]);
  });

  it('follows the language at once, `system` means the system', async () => {
    const store = make('desktop');
    await store.init();
    store.set('general.language', 'de');
    expect(language()).toBe('de');
    expect(document.documentElement.lang).toBe('de');
    store.set('general.language', 'en');
    expect(language()).toBe('en');
    store.reset(['general.language']);
    expect(store.get('general.language')).toBe('system');
  });

  describe('in a browser (A35)', () => {
    it('keeps the settings of the device in the browser, the others on the server', async () => {
      api.stored = { 'cache.thumbsGiB': 5, 'viewer.pinToolbar': true };
      const store = make('web');
      await store.init();
      // what a desktop app once wrote for the device does not reach this browser
      expect(store.get('viewer.pinToolbar')).toBe(false);
      expect(store.get('cache.thumbsGiB')).toBe(5);
      store.set('general.language', 'de');
      store.set('grid.fit', 'cover');
      await vi.runAllTimersAsync();
      expect(saves()).toEqual([]);
      expect(JSON.parse(device.map.get(DEVICE_SETTINGS_KEY)!)).toEqual({
        v: 1,
        settings: { 'general.language': 'de', 'grid.fit': 'cover' },
      });
      store.set('cache.previewsGiB', 8);
      await vi.runAllTimersAsync();
      expect(saves()).toEqual(['save {"cache.thumbsGiB":5,"cache.previewsGiB":8}']);
    });

    it('speaks the language of the device before the server has answered', () => {
      device.setItem(
        DEVICE_SETTINGS_KEY,
        JSON.stringify({ v: 1, settings: { 'general.language': 'de', 'cache.thumbsGiB': 1 } }),
      );
      const store = make('web');
      expect(language()).toBe('de');
      // a server setting in the browser's storage is nobody's
      expect(store.get('cache.thumbsGiB')).toBe(2);
    });

    it('survives broken or blocked storage', async () => {
      device.setItem(DEVICE_SETTINGS_KEY, '{ not json');
      const store = make('web');
      await store.init();
      expect(store.get('general.language')).toBe('system');
      device.setItem = () => {
        throw new Error('quota');
      };
      store.set('viewer.pinToolbar', true);
      expect(store.get('viewer.pinToolbar')).toBe(true);
    });
  });
});
