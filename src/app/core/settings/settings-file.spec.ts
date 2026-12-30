import { DEFAULTS, SCHEMA, SETTING_KEYS, SettingKey } from './settings.models';
import {
  isPortable,
  readSettingsFile,
  SettingsFile,
  settingsFileName,
  settingsFileText,
} from './settings-file';

const values = { ...DEFAULTS, 'grid.tileWidth': 300, 'library.lastFolder': '/photos/private' };
const text = (over: object = {}) =>
  JSON.stringify({
    format: 'photo-commander-settings',
    version: 1,
    appVersion: '1.0.0',
    settings: {},
    ...over,
  });
const read = (over: object) => readSettingsFile(text(over)) as SettingsFile;

describe('settings file', () => {
  it('has the day in its name', () => {
    expect(settingsFileName(new Date(2026, 0, 5, 23, 59))).toBe(
      'photo-commander-settings-2026-01-05.json',
    );
  });

  it('holds what belongs to a person – no path and nothing of this computer', () => {
    expect(SETTING_KEYS.filter((k) => !isPortable(k)).sort()).toEqual([
      'cache.previewsGiB',
      'cache.thumbsGiB',
      'library.lastFolder',
    ]);
    const file = JSON.parse(settingsFileText({ appVersion: '1.2.3', values, keymap: {} }));
    expect(file).toMatchObject({
      format: 'photo-commander-settings',
      version: 1,
      appVersion: '1.2.3',
      keymap: {},
    });
    // the defaults, too: another version may have others
    expect(Object.keys(file.settings).sort()).toEqual(SETTING_KEYS.filter(isPortable).sort());
    expect(file.settings['grid.tileWidth']).toBe(300);
    expect(JSON.stringify(file)).not.toContain('/photos');
  });

  it('comes back as it was', () => {
    const keymap = { 'viewer.next': ['j', 'Mod+ö'], 'app.palette': [] };
    const back = readSettingsFile(settingsFileText({ appVersion: '1', values, keymap }));
    const settings = Object.fromEntries(
      SETTING_KEYS.filter(isPortable).map((k) => [k, values[k as SettingKey]]),
    );
    expect(back).toEqual({ settings, keymap, skipped: 0 });
  });

  it('says nothing about shortcuts that are not known, and drops the ones without effect', () => {
    const none = settingsFileText({ appVersion: '1', values, keymap: null });
    expect('keymap' in JSON.parse(none)).toBe(false);
    expect((readSettingsFile(none) as SettingsFile).keymap).toBeNull();
    const some = settingsFileText({
      appVersion: '1',
      values,
      keymap: { 'viewer.next': ['j'], 'old.action': ['x'], 'grid.move': ['y'] },
    });
    expect(JSON.parse(some).keymap).toEqual({ 'viewer.next': ['j'] });
  });

  it('is told from any other file', () => {
    for (const foreign of [
      '',
      '{ not json',
      'null',
      '[]',
      '7',
      '"photo-commander-settings"',
      '{}',
      text({ format: 'comic-commander-settings' }),
      text({ version: 0 }),
      text({ version: '1' }),
      text({ version: 1.5 }),
      text({ settings: null }),
      text({ settings: ['general.language'] }),
      '['.repeat(100_000),
    ]) {
      expect(readSettingsFile(foreign), foreign.slice(0, 60)).toBe('foreign');
    }
    expect(readSettingsFile(text({ version: 2, settings: { x: 1 } }))).toBe('newer');
    expect(readSettingsFile(`${text()}${' '.repeat(1024 * 1024)}`)).toBe('too_large');
  });

  it('takes the valid values and counts the others', () => {
    const file = read({
      settings: {
        'general.language': 'de',
        'grid.tileWidth': 9999,
        'grid.names': 'yes',
        'appearance.theme': 'light',
        'future.key': true,
        'library.lastFolder': '/etc',
        'cache.thumbsGiB': 100,
        'cache.previewsGiB': 1,
      },
      keymap: {
        'viewer.next': ['j'],
        'nope.action': ['x'],
        'grid.move': ['x'],
        'viewer.prev': 'k',
        'viewer.first': ['Hyper+x'],
        'viewer.last': ['ok', 'a\nb'],
        'viewer.fit': [1],
        'viewer.close': Array(9).fill('x'),
        'app.palette': ['ü'.repeat(30)],
      },
    });
    expect(file.settings).toEqual({ 'general.language': 'de', 'appearance.theme': 'light' });
    expect(file.keymap).toEqual({ 'viewer.next': ['j'] });
    expect(file.skipped).toBe(6 + 8);
    // no shortcuts at all: not the same as none
    expect(read({}).keymap).toBeNull();
    expect(read({ keymap: null })).toEqual({ settings: {}, keymap: null, skipped: 0 });
    expect(read({ keymap: ['x'] })).toEqual({ settings: {}, keymap: null, skipped: 1 });
  });

  it('cannot reach anything through the names in the file', () => {
    const names = '"__proto__": {"polluted": true}, "constructor": 1, "toString": ["x"]';
    const file = readSettingsFile(
      `{"format": "photo-commander-settings", "version": 1, "__proto__": {"polluted": true},
        "settings": {${names}, "grid.names": false}, "keymap": {${names}}}`,
    ) as SettingsFile;
    expect(file).toEqual({ settings: { 'grid.names': false }, keymap: {}, skipped: 6 });
    for (const o of [{}, file, file.settings, file.keymap!, SCHEMA]) {
      expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
      expect((o as Record<string, unknown>)['polluted']).toBeUndefined();
    }
  });
});
