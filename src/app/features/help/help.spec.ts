import { TestBed } from '@angular/core/testing';
import { catalogProblems } from '../../../testing/catalog-check';
import { fakes } from '../../../testing/setup';
import { AboutApi } from '../../core/about/about-api';
import { ACTIONS } from '../../core/actions/action-catalog';
import { ActionService } from '../../core/actions/action.service';
import { buildKeymap } from '../../core/actions/keymap';
import { Os } from '../../core/actions/platform';
import { formatChord } from '../../core/actions/shortcut';
import { Host } from '../../core/backend/host';
import { setLanguage } from '../../core/i18n/i18n';
import { DialogService } from '../../shared/dialog/dialog.service';
import { AboutDialog } from './about-dialog';
import { ShortcutsDialog } from './shortcuts-dialog';

describe('ShortcutsDialog', () => {
  async function render(host: Host = 'desktop', os: Os = 'other') {
    fakes({ host, os });
    const fixture = TestBed.createComponent(ShortcutsDialog);
    const el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();
    const rows = () =>
      [...el.querySelectorAll('.row')].map((r) => ({
        label: r.querySelector('dt')!.textContent!.trim(),
        keys: [...r.querySelectorAll('kbd')].map((k) => k.textContent!.trim()),
      }));
    const search = async (text: string) => {
      const input = el.querySelector<HTMLInputElement>('input[type=search]')!;
      input.value = text;
      input.dispatchEvent(new Event('input'));
      await fixture.whenStable();
      return rows().map((r) => r.label);
    };
    return { fixture, el, rows, search, actions: TestBed.inject(ActionService) };
  }

  it('shows every key of every host and OS exactly once', async () => {
    for (const host of ['desktop', 'web'] as const) {
      for (const os of ['mac', 'other'] as const) {
        TestBed.resetTestingModule();
        const { rows } = await render(host, os);
        const missing: string[] =
          host === 'web'
            ? ['photo.reveal', 'photo.openExternal', 'app.quit', 'app.focusMenu']
            : ['photo.download'];
        const { chords } = buildKeymap(os);
        const expected = ACTIONS.filter((a) => !missing.includes(a.id))
          .map((a) => ({
            label: a.label,
            keys: (a.builtin ?? chords.get(a.id) ?? []).map((c) => formatChord(c, os)),
          }))
          .filter((r) => r.keys.length > 0);
        const byLabel = (x: { label: string }, y: { label: string }) =>
          x.label < y.label ? -1 : 1;
        expect(rows().sort(byLabel), `${host} ${os}`).toEqual(expected.sort(byLabel));
      }
    }
  });

  it('also has what is not on the screen: tree, large view, keys of the table', async () => {
    const { rows, el } = await render('desktop', 'mac');
    const keys = (label: string) => rows().find((r) => r.label === label)?.keys;
    expect(keys('Move between photos')).toEqual(['←', '→', '↑', '↓']);
    expect(keys('Collapse, or go to the parent')).toEqual(['←']);
    expect(keys('Rotate view left')).toEqual(['[', '⇧L']);
    expect(keys('Full screen')).toEqual(['F', 'F11', '⌃⌘F'].map((k) => k.replace('⌃⌘', '⌘⌃')));
    expect([...el.querySelectorAll('h3')].map((h) => h.textContent)).toEqual([
      'Folders',
      'View',
      'Photos',
      'Tagging',
      'Selected photo',
      'Folder tree',
      'Large view',
      'Editor',
      'App',
    ]);
  });

  it('follows the keymap in force', async () => {
    const { fixture, actions, rows } = await render();
    actions.keymap.set(buildKeymap('other', { 'photos.sort.taken': ['Mod+Shift+d'] }));
    await fixture.whenStable();
    expect(rows()).toContainEqual({ label: 'Sort by date taken', keys: ['Ctrl+Shift+D'] });
  });

  it('searches names and keys, and speaks German', async () => {
    const { search, el, fixture } = await render();
    expect(await search('rotate left')).toEqual(['Rotate view left']);
    expect(await search('ctrl+k')).toEqual(['Command palette…']);
    expect(await search('drehen links')).toEqual(['Rotate view left']);
    expect(el.querySelector('[role=status]')?.textContent).toBe('1 action');
    expect(await search('zzz')).toEqual([]);
    expect(el.querySelector('[role=status]')?.textContent).toBe('No shortcut matches.');
    setLanguage('de');
    await fixture.whenStable();
    expect(el.querySelector('h2')?.textContent).toBe('Tastaturkürzel');
    expect(await search('befehlspalette')).toEqual(['Befehlspalette …']);
  });

  it('explains keymap.json on the desktop, with the ids and the actions without a shortcut', async () => {
    const { el, fixture, rows, search } = await render();
    const labels = () => rows().map((r) => r.label);
    expect(labels()).not.toContain('Sort by name');
    const details = el.querySelector('details')!;
    expect(details.textContent).toContain('keymap.json');
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    await fixture.whenStable();
    expect(rows().length).toBe(el.querySelectorAll('code').length);
    expect(await search('photos.sort.name')).toEqual([
      expect.stringMatching(/^Sort by name\s+photos\.sort\.name$/),
    ]);
    expect(el.querySelector('.none')?.textContent).toBe('none');
    // the example works as it stands
    const example = JSON.parse(el.querySelector('pre')!.textContent!) as {
      bindings: Record<string, string[]>;
    };
    expect(buildKeymap('mac', example.bindings).notes).toEqual([]);

    TestBed.resetTestingModule();
    expect((await render('web')).el.querySelector('details')).toBeNull();
  });
});

describe('AboutDialog', () => {
  const linux = { name: 'x', version: '0.1.0', os: 'linux', arch: 'x86_64' };

  async function render(host: Host, appInfo = () => Promise.resolve(linux)) {
    fakes({ host, providers: [{ provide: AboutApi, useValue: { appInfo } }] });
    TestBed.inject(DialogService).show('about');
    const fixture = TestBed.createComponent(AboutDialog);
    await fixture.whenStable();
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  it('shows version, platform, licence and what it is built with', async () => {
    const el = await render('web');
    for (const text of [
      'Photo Commander',
      'Version 0.1.0',
      'Linux · x86_64',
      'MIT',
      'GuiExpert Table',
      'craft-libs',
      'THIRD-PARTY-NOTICES.txt',
    ]) {
      expect(el.textContent, text).toContain(text);
    }
    expect(el.querySelector('img')?.getAttribute('src')).toBe('logo.svg');
  });

  it('links to the source only in a browser: a link would leave the app', async () => {
    const repo = 'https://github.com/krocon/photo-commander';
    const link = (await render('web')).querySelector('a')!;
    expect(link.href).toBe(repo);
    expect(link.target).toBe('_blank');
    expect(link.rel).toContain('noopener');
    TestBed.resetTestingModule();
    const el = await render('desktop');
    expect(el.querySelector('a')).toBeNull();
    expect(el.querySelector('.url')?.textContent?.trim()).toBe(repo);
  });

  it('does without the backend', async () => {
    const el = await render('desktop', () => Promise.reject(new Error('gone')));
    expect(el.textContent).toContain('Version –');
  });
});

it('has all texts in German', () => {
  expect(catalogProblems()).toEqual([]);
});
