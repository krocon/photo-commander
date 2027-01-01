import { TestBed } from '@angular/core/testing';
import { fakes, openWith, tick } from '../../../testing/setup';
import { photo, photos } from '../../../testing/fixtures';
import { catalogProblems } from '../../../testing/catalog-check';
import { setLanguage } from '../../core/i18n/i18n';
import { Host } from '../../core/backend/host';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { NoticeService } from '../../shared/notices';
import { EditorStore } from '../editor/editor.store';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { ViewerStore } from '../viewer/viewer.store';
import { LayoutStore } from './layout.store';
import { Toolbar } from './toolbar';
import { ViewActions } from './view-actions';

async function setup(path = '/photos', narrow = false, host: Host = 'web') {
  const api = fakes({ host });
  TestBed.inject(ViewActions).register();
  const layout = TestBed.inject(LayoutStore);
  layout.narrow.set(narrow);
  const store = TestBed.inject(PhotosStore);
  const library = TestBed.inject(LibraryStore);
  await openWith(api.photos, photos(12), path);
  const mount = async () => {
    const fixture = TestBed.createComponent(Toolbar);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    await fixture.whenStable();
    return { fixture, el };
  };
  const { fixture, el } = await mount();
  const field = () => el.querySelector('input')!;
  const button = (name: string) =>
    [...el.querySelectorAll('button')].find((b) =>
      (b.getAttribute('aria-label') ?? b.textContent!).trim().startsWith(name),
    )!;
  const key = async (k: string, target: Element = document.activeElement!) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    await fixture.whenStable();
    return e;
  };
  const type = async (text: string) => {
    field().value = text;
    field().dispatchEvent(new Event('input'));
    await fixture.whenStable();
  };
  return { api, layout, store, library, fixture, mount, el, field, button, key, type };
}

describe('Toolbar: search field', () => {
  it('gets the focus on request, with the caret behind what was typed', async () => {
    const { layout, store, field, fixture } = await setup();
    expect(document.activeElement).not.toBe(field());
    // a digit in the grid starts the search (E2)
    store.query.set('4');
    layout.focusSearch();
    await fixture.whenStable();
    expect(document.activeElement).toBe(field());
    expect([field().value, field().selectionStart, field().selectionEnd]).toEqual(['4', 1, 1]);
  });

  it('answers a request that came before it was there, but none twice', async () => {
    const { layout, field, fixture, mount } = await setup();
    fixture.destroy();
    layout.focusSearch();
    const again = await mount();
    expect(document.activeElement).toBe(again.el.querySelector('input'));
    again.fixture.destroy();
    // the focus mode ends: nobody asked for the field
    const third = await mount();
    expect(document.activeElement).not.toBe(third.el.querySelector('input'));
    expect(field()).toBeDefined();
  });

  it('filters while typing; ↓ and Enter go to the grid', async () => {
    const { layout, store, field, type, key } = await setup();
    await type('0012');
    expect(store.visible()).toHaveLength(1);
    expect((await key('ArrowDown', field())).defaultPrevented).toBe(true);
    expect((await key('Enter', field())).defaultPrevented).toBe(true);
    expect(layout.gridRequests()).toBe(2);
    expect(store.query()).toBe('0012');
  });

  it('Esc clears the text and keeps the cursor, a second one goes to the grid', async () => {
    const { layout, store, field, type, key } = await setup();
    store.format.set('jpeg');
    await type('0012');
    let outside = 0;
    document.body.addEventListener('keydown', () => outside++, { once: true });
    expect((await key('Escape', field())).defaultPrevented).toBe(true);
    expect([store.query(), field().value, layout.gridRequests()]).toEqual(['', '', 0]);
    expect(store.currentPhoto()?.name).toBe('IMG_0012.jpg');
    // the format is not a matter of the field
    expect(store.format()).toBe('jpeg');
    await key('Escape', field());
    expect(layout.gridRequests()).toBe(1);
    expect(outside).toBe(0);
  });

  it('has a button that clears it and keeps the field', async () => {
    const { el, store, field, type, fixture } = await setup();
    expect(el.querySelector('.clear')).toBeNull();
    await type('x');
    el.querySelector<HTMLElement>('.clear')!.click();
    await fixture.whenStable();
    expect(store.query()).toBe('');
    expect(document.activeElement).toBe(field());
  });
});

describe('Toolbar: buttons', () => {
  it('run their action and show label, shortcut and state', async () => {
    const { layout, button, fixture } = await setup();
    const sidebar = button('Folder sidebar');
    expect(sidebar.title).toBe('Folder sidebar (B)');
    expect(sidebar.getAttribute('aria-pressed')).toBe('true');
    sidebar.click();
    await fixture.whenStable();
    expect(layout.sidebar()).toBe(false);
    expect(sidebar.getAttribute('aria-pressed')).toBe('false');
    button('Settings').click();
    expect(TestBed.inject(DialogService).open()).toBe('settings');
    setLanguage('de');
    await fixture.whenStable();
    expect(sidebar.title).toBe('Ordnerleiste (B)');
  });

  it('shows a labeled Edit button that opens the cursor photo straight into the editor', async () => {
    const { el, layout, store, fixture } = await setup();
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    const editBtn = el.querySelector<HTMLButtonElement>('.edit-btn');
    expect(editBtn).not.toBeNull();
    expect(editBtn!.textContent?.trim()).toBe('Edit');
    expect(editBtn!.title).toBe('Edit photo (E)');
    expect(editBtn!.hasAttribute('aria-disabled')).toBe(false);

    editBtn!.click();
    await fixture.whenStable();
    expect(viewer.open()).toBe(true);
    expect(editor.active()).toBe(true);
    expect(layout.inspector()).toBe(true);

    // When no photos are visible and viewer is closed, Edit is disabled
    viewer.close();
    store.query.set('does-not-match-anything');
    await fixture.whenStable();
    expect(editBtn!.getAttribute('aria-disabled')).toBe('true');
  });

  it('one that is not possible keeps the focus and does nothing', async () => {
    const { library, button, fixture } = await setup();
    const back = button('Back');
    expect([back.disabled, back.getAttribute('aria-disabled')]).toEqual([false, 'true']);
    await library.open('/photos/2025');
    await fixture.whenStable();
    expect(back.hasAttribute('aria-disabled')).toBe(false);
    back.focus();
    back.click();
    await tick();
    await fixture.whenStable();
    expect(library.path()).toBe('/photos');
    expect(document.activeElement).toBe(back);
  });

  it('are one tab stop with arrows between them', async () => {
    const { el, button, key } = await setup();
    const stops = () => [...el.querySelectorAll('button')].filter((b) => b.tabIndex === 0);
    expect(stops()).toEqual([button('Folder sidebar')]);
    button('Folder sidebar').focus();
    await key('ArrowRight');
    expect(document.activeElement).toBe(button('Back'));
    expect(stops()).toEqual([button('Back')]);
    await key('End');
    expect(document.activeElement).toBe(button('More'));
    await key('ArrowRight');
    expect(document.activeElement).toBe(button('More'));
    await key('Home');
    expect(document.activeElement).toBe(button('Folder sidebar'));
  });

  it('do not take the keys away from the grid when clicked', async () => {
    const { button } = await setup();
    const e = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    button('Include subfolders').dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
  });

  it('sort and format are menus with the keys of a menu', async () => {
    const { api, el, store, button, key, fixture } = await setup();
    const settings = TestBed.inject(SettingsStore);
    button('Sort').focus();
    await key('ArrowDown');
    const entries = () => [...el.querySelectorAll<HTMLElement>('[role=menu] [tabindex]')];
    expect(entries().map((e) => e.getAttribute('aria-checked'))).toEqual([
      'true',
      ...Array(5).fill('false'),
    ]);
    expect(document.activeElement).toBe(entries()[0]);
    await key('ArrowUp');
    expect(document.activeElement?.getAttribute('role')).toBe('menuitemcheckbox');
    await key('Home');
    await key('ArrowDown');
    await key('ArrowDown');
    await key('Enter');
    expect(settings.get('library.sort')).toBe('modified');
    expect(entries()).toHaveLength(0);
    expect(document.activeElement).toBe(button('Sort'));
    expect(button('Sort').title).toBe('Sort: Date modified');

    api.photos.last.emit({ kind: 'batch', photos: [photo('x.nef')] });
    button('Format').click();
    await fixture.whenStable();
    entries()[2].click();
    expect(store.format()).toBe('raw');
    button('Format').click();
    await fixture.whenStable();
    expect((await key('Escape')).defaultPrevented).toBe(true);
    expect(entries()).toHaveLength(0);
  });

  it('a browser has no menu bar: what else needs a key is behind a button', async () => {
    const { el, layout, button, fixture } = await setup();
    const labels = () =>
      [...el.querySelectorAll('[role=menu] .label')].map((l) => l.textContent?.trim());
    expect([...el.querySelectorAll('button')].at(-1)).toBe(button('More'));
    button('More').click();
    await fixture.whenStable();
    expect(labels()).toEqual([
      'Read folder again',
      'Hide all panels',
      'Command palette…',
      'Export settings…',
      'Import settings…',
      'About Photo Commander',
    ]);
    // the button goes with the bar: say what brings both back
    el.querySelectorAll<HTMLElement>('[role=menu] [tabindex]')[1].click();
    expect(layout.focusMode()).toBe(true);
    expect(TestBed.inject(NoticeService).notice()?.text).toBe(
      'Bars hidden. H or the context menu brings them back.',
    );
  });

  it('the desktop app has a menu bar and no such button', async () => {
    const { button } = await setup('/photos', false, 'desktop');
    expect(button('More')).toBeUndefined();
    expect(button('Settings')).toBeDefined();
  });

  it('a narrow window keeps the most important and puts the rest in a menu', async () => {
    const { el, layout, button, fixture } = await setup('/photos/2025', true);
    const names = [...el.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(['Folder sidebar (B)', 'Back (Alt+←)', 'More']);
    expect(el.querySelector('nav')?.textContent?.trim()).toBe('2025');
    button('More').click();
    await fixture.whenStable();
    const entries = [...el.querySelectorAll('[role=menu] .label')].map((l) =>
      l.textContent?.trim(),
    );
    for (const label of ['Up one folder', 'Sort by date taken', 'Show RAW only', 'Photo info']) {
      expect(entries).toContain(label);
    }
    expect(entries.slice(-4)).toEqual([
      'Settings…',
      'Export settings…',
      'Import settings…',
      'About Photo Commander',
    ]);
    layout.narrow.set(false);
    await fixture.whenStable();
    expect(button('Include subfolders')).toBeDefined();
  });

  it('filters by rating, colour labels (multi-select) and rejected flag', async () => {
    const { el, store, button, fixture, layout } = await setup();
    const menuItems = () => [...el.querySelectorAll<HTMLElement>('[role=menu] [tabindex]')];

    button('Rating:').click();
    await fixture.whenStable();
    // 0: All ratings, 1: Unrated, 2: >=1, 3: >=2, 4: >=3, 5: >=4, 6: 5★
    menuItems()[5].click();
    await fixture.whenStable();
    expect(store.minRating()).toBe(4);
    expect(button('Rating:').classList.contains('marked')).toBe(true);

    const red = button('Filter: Red');
    const blue = button('Filter: Blue');
    red.click();
    blue.click();
    await fixture.whenStable();
    expect([...store.colors()].sort()).toEqual(['blue', 'red']);
    expect(red.getAttribute('aria-pressed')).toBe('true');
    expect(blue.getAttribute('aria-pressed')).toBe('true');
    red.click();
    await fixture.whenStable();
    expect([...store.colors()]).toEqual(['blue']);

    button('Rejected:').click();
    await fixture.whenStable();
    menuItems()[1].click();
    await fixture.whenStable();
    expect(store.rejectedFilter()).toBe('hide');
    expect(button('Rejected:').classList.contains('marked')).toBe(true);

    // Narrow mode reflects active tag filters on More button
    layout.narrow.set(true);
    await fixture.whenStable();
    expect(button('More').classList.contains('marked')).toBe(true);
  });
});

describe('Breadcrumbs', () => {
  it('lead to the folders above, with the cursor on the way back', async () => {
    const { api, store, library, el, button } = await setup('/photos/2025/Bergtour');
    expect(el.querySelector('[aria-current]')?.textContent).toBe('Bergtour');
    button('photos').click();
    await tick();
    expect(library.path()).toBe('/photos');
    api.photos.last.finish(photos(2));
    expect(store.current()).toMatchObject({ path: '/photos/2025' });
  });

  it('keep both ends of a long way, the middle is a menu', async () => {
    const { el, library, button, fixture } = await setup('/photos/a/b/c/d/e');
    const shown = () => [...el.querySelectorAll('nav li')].map((li) => li.textContent?.trim());
    expect(shown()).toEqual(['photos', '', 'd', 'e']);
    button('Folders in between').click();
    await fixture.whenStable();
    const entries = [...el.querySelectorAll<HTMLElement>('nav [role=menuitem]')];
    expect(entries.map((e) => e.textContent?.trim())).toEqual(['a', 'b', 'c']);
    entries[1].click();
    await tick();
    expect(library.path()).toBe('/photos/a/b');
  });

  it('stay while the next folder is asked for, and go when it cannot be opened', async () => {
    const { api, el, library, fixture } = await setup('/photos/2025');
    const way = () => el.querySelector('nav')?.textContent?.trim();
    api.photos.failOpen = { code: 'not_found', message: '' };
    const opening = library.open('/photos/gone');
    TestBed.tick();
    expect(way()).toContain('2025');
    await opening;
    await fixture.whenStable();
    expect(way()).toBe('');
  });
});

it('every text is there in both languages', () => {
  expect(catalogProblems()).toEqual([]);
});
