import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { ActionService } from '../../core/actions/action.service';
import { Host } from '../../core/backend/host';
import { MAX_SETTINGS_FILE, settingsFileName } from '../../core/settings/settings-file';
import { SettingsStore } from '../../core/settings/settings.store';
import { NoticeService } from '../../shared/notices';
import { ImportPlan, SettingsTransfer } from './settings-transfer';

const file = (content: object | string, name = 'x.json') =>
  new File([typeof content === 'string' ? content : JSON.stringify(content)], name);
const export1 = (over: object = {}) =>
  file({
    format: 'photo-commander-settings',
    version: 1,
    appVersion: '1.0.0',
    settings: { 'general.language': 'en', 'grid.tileWidth': 300 },
    ...over,
  });

describe('SettingsTransfer', () => {
  async function setup(host: Host) {
    const api = fakes({ host });
    const store = TestBed.inject(SettingsStore);
    await store.init();
    const transfer = TestBed.inject(SettingsTransfer);
    const notices = TestBed.inject(NoticeService);
    return {
      ...api,
      store,
      transfer,
      actions: TestBed.inject(ActionService),
      notice: () => notices.notice(),
      plan: async (f: File) => (await transfer.read(f)) as ImportPlan,
    };
  }

  afterEach(() => vi.unstubAllGlobals());

  describe('export', () => {
    it('is a download in a browser', async () => {
      const { transfer, store, keymap, notice, settings } = await setup('web');
      const blobs: Blob[] = [];
      vi.stubGlobal(
        'URL',
        Object.assign(class extends URL {}, {
          createObjectURL: (b: Blob) => `blob:${blobs.push(b)}`,
          revokeObjectURL: () => undefined,
        }),
      );
      const clicked: string[] = [];
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        clicked.push(`${this.href} ${this.download}`);
      });
      store.set('grid.tileWidth', 300);
      keymap.bindings = { 'viewer.next': ['j'] };
      await transfer.export();
      click.mockRestore();
      const name = settingsFileName(new Date());
      expect(clicked).toEqual([`blob:1 ${name}`]);
      expect(document.querySelector('a[download]')).toBeNull();
      const content = JSON.parse(await blobs[0].text());
      expect(content.settings['grid.tileWidth']).toBe(300);
      expect(content.keymap).toEqual({ 'viewer.next': ['j'] });
      expect(content.appVersion).toBe('0');
      expect(settings.calls.filter((c) => c.startsWith('export'))).toEqual([]);
      expect(notice()).toMatchObject({ kind: 'info', text: `Settings exported: ${name}` });
    });

    it('goes through the dialog of the system on the desktop', async () => {
      const { transfer, settings, notice } = await setup('desktop');
      settings.exportedAs = 'mine.json';
      await transfer.export();
      const name = settingsFileName(new Date());
      expect(settings.calls.at(-1)).toBe(`export ${name}`);
      expect(JSON.parse(settings.exported).format).toBe('photo-commander-settings');
      expect(notice()?.text).toBe('Settings exported: mine.json');
    });

    it('says nothing when the dialog was closed, and why it failed', async () => {
      const { transfer, settings, notice } = await setup('desktop');
      settings.exportedAs = null;
      await transfer.export();
      expect(notice()).toBeNull();
      settings.failExport = { code: 'in_photo_folder', message: 'x', path: '/photos/x.json' };
      await transfer.export();
      expect(notice()?.kind).toBe('error');
      expect(notice()?.text).toMatch(/^The settings were not exported\. .*never writes/);
      settings.failExport = { code: 'permission_denied', message: 'x' };
      await transfer.export();
      expect(notice()?.text).not.toContain('read');
    });

    it('leaves out shortcuts that could not be read, instead of saying there are none', async () => {
      const { transfer, settings, keymap } = await setup('desktop');
      keymap.warning = { code: 'broken', file: 'keymap.json.bad' };
      await transfer.export();
      expect('keymap' in JSON.parse(settings.exported)).toBe(false);
    });
  });

  describe('import', () => {
    it('looks first and changes nothing', async () => {
      const { plan, settings, store } = await setup('desktop');
      const p = await plan(export1({ settings: { 'grid.tileWidth': 300, 'x.y': 1 } }));
      expect(p).toMatchObject({
        fileName: 'x.json',
        settings: { 'grid.tileWidth': 300 },
        taken: { settings: 1, shortcuts: 0 },
        skipped: 1,
      });
      expect(store.get('grid.tileWidth')).toBe(220);
      expect(settings.calls).toEqual(['load']);
    });

    it('names the reason for a file it cannot use', async () => {
      const { transfer } = await setup('desktop');
      const big = file(' '.repeat(MAX_SETTINGS_FILE + 1));
      const text = vi.spyOn(big, 'text');
      expect(await transfer.read(big)).toBe('too_large');
      expect(text).not.toHaveBeenCalled();
      expect(await transfer.read(file('{ nope'))).toBe('foreign');
      expect(await transfer.read(export1({ version: 2 }))).toBe('newer');
      expect(await transfer.read(export1({ settings: { x: 1 } }))).toBe('nothing');
      const gone = export1();
      gone.text = () => Promise.reject(new DOMException('gone', 'NotFoundError'));
      expect(await transfer.read(gone)).toBe('unreadable');
    });

    it('makes the settings what the file says; what it does not name stays', async () => {
      const { plan, transfer, store, settings, notice } = await setup('desktop');
      store.set('grid.tileWidth', 400);
      store.set('grid.names', false);
      store.set('cache.thumbsGiB', 9);
      store.set('library.lastFolder', '/photos/2025');
      const p = await plan(
        // 220 is the default: the file says so, so it is set
        export1({ settings: { 'grid.tileWidth': 220, 'appearance.theme': 'light', nope: 1 } }),
      );
      expect(await transfer.apply(p)).toBeNull();
      expect(settings.stored).toEqual({
        'grid.names': false,
        'cache.thumbsGiB': 9,
        'library.lastFolder': '/photos/2025',
        'appearance.theme': 'light',
      });
      expect(notice()).toMatchObject({ kind: 'info', text: 'Imported: 2 settings. Skipped: 1.' });
    });

    it('reads the folder again when the subfolders are switched', async () => {
      const { plan, transfer, photos: photosApi, store } = await setup('web');
      await openWith(photosApi, photos(2));
      const p = await plan(export1({ settings: { 'library.recursive': true } }));
      await transfer.apply(p);
      expect(store.get('library.recursive')).toBe(true);
      expect(photosApi.calls.at(-1)).toBe('open /photos recursive');
      const before = photosApi.calls.length;
      await transfer.apply(p);
      expect(photosApi.calls).toHaveLength(before);
    });

    it('speaks the language of the file at once', async () => {
      const { plan, transfer, notice } = await setup('web');
      await transfer.apply(await plan(export1({ settings: { 'general.language': 'de' } })));
      expect(notice()?.text).toBe('Importiert: 1 Einstellung.');
    });

    it('says when the settings could not be saved', async () => {
      const { plan, transfer, settings, notice } = await setup('desktop');
      settings.failSave = { code: 'permission_denied', message: 'x' };
      await transfer.apply(await plan(export1()));
      expect(notice()).toMatchObject({ kind: 'error' });
      expect(notice()?.text).toMatch(/^The settings could not be saved\./);
    });

    it('replaces the shortcuts on the desktop, they work at once', async () => {
      const { plan, transfer, keymap, actions, notice } = await setup('desktop');
      keymap.bindings = { 'viewer.prev': ['q'] };
      await actions.loadOverrides();
      const p = await plan(export1({ keymap: { 'viewer.next': ['j', 'n'] } }));
      expect(p).toMatchObject({ replacesShortcuts: true, shortcutsStay: false });
      expect(p.taken.shortcuts).toBe(1);
      await transfer.apply(p);
      expect(keymap.saved).toEqual([{ 'viewer.next': ['j', 'n'] }]);
      expect(actions.chords('viewer.next')).toContain('n');
      expect(actions.chords('viewer.prev')).not.toContain('q');
      expect(notice()?.text).toBe('Imported: 2 settings, 1 shortcut.');
      // the same once more: nothing to write
      const again = await plan(export1({ keymap: { 'viewer.next': ['j', 'n'] } }));
      expect(again).toMatchObject({ keymap: null, replacesShortcuts: false });
      expect(again.taken.shortcuts).toBe(1);
    });

    it('an export without own shortcuts removes them, one that is silent does not', async () => {
      const { plan, keymap } = await setup('desktop');
      keymap.bindings = { 'viewer.prev': ['q'] };
      expect(await plan(export1({ settings: {}, keymap: {} }))).toMatchObject({
        keymap: {},
        replacesShortcuts: true,
      });
      expect(await plan(export1())).toMatchObject({ keymap: null, replacesShortcuts: false });
    });

    it('changes nothing at all when the shortcuts cannot be written', async () => {
      const { plan, transfer, keymap, store, notice } = await setup('desktop');
      keymap.failSave = { code: 'io', message: 'x' };
      const p = await plan(export1({ keymap: { 'viewer.next': ['n'] } }));
      expect(await transfer.apply(p)).toMatch(/^The shortcuts could not be saved\. .*disk/);
      expect(store.get('grid.tileWidth')).toBe(220);
      expect(notice()).toBeNull();
    });

    it('leaves the shortcuts of a server alone and says so', async () => {
      const { plan, transfer, keymap, notice } = await setup('web');
      keymap.bindings = { 'viewer.prev': ['q'] };
      const p = await plan(export1({ keymap: { 'viewer.next': ['n'], 'viewer.first': ['m'] } }));
      expect(p).toMatchObject({ keymap: null, shortcutsStay: true, replacesShortcuts: false });
      expect([p.taken.shortcuts, p.skipped]).toEqual([0, 2]);
      await transfer.apply(p);
      expect(keymap.saved).toEqual([]);
      expect(notice()?.text).toBe('Imported: 2 settings. Skipped: 2.');
      // an export of the same server
      const own = await plan(export1({ keymap: { 'viewer.prev': ['q'] } }));
      expect(own).toMatchObject({ shortcutsStay: false, skipped: 0 });
      expect(own.taken.shortcuts).toBe(1);
      // the settings of this browser do not need the server
      keymap.failLoad = { code: 'backend_unavailable', message: '' };
      expect((await plan(export1())).taken.settings).toBe(2);
    });
  });
});
