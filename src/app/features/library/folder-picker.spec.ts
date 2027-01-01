import { TestBed } from '@angular/core/testing';
import { fakes, tick } from '../../../testing/setup';
import { ref } from '../../../testing/fixtures';
import { DialogService } from '../../shared/dialog/dialog.service';
import { FolderPicker } from './folder-picker';
import { LibraryStore } from './library.store';

async function setup(open?: string, prepare?: (api: ReturnType<typeof fakes>) => void) {
  const api = fakes();
  prepare?.(api);
  const library = TestBed.inject(LibraryStore);
  await library.init();
  if (open) await library.open(open);
  const dialogs = TestBed.inject(DialogService);
  dialogs.show('folderPicker');
  const fixture = TestBed.createComponent(FolderPicker);
  const el = fixture.nativeElement as HTMLElement;
  document.body.append(el);
  const settle = async () => {
    await tick();
    await tick();
    await fixture.whenStable();
  };
  await settle();
  const list = () => el.querySelector<HTMLElement>('[role=listbox]')!;
  const options = () => [...el.querySelectorAll('[role=option]')].map((o) => o.textContent?.trim());
  const marked = () =>
    el.querySelector(`#${list().getAttribute('aria-activedescendant')}`)?.textContent?.trim();
  const place = () => el.querySelector('.where p')?.textContent;
  const button = () => el.querySelector<HTMLButtonElement>('.primary')!;
  const key = async (...keys: string[]) => {
    for (const k of keys) {
      list().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
      await settle();
    }
  };
  return { api, library, dialogs, el, settle, list, options, marked, place, button, key };
}

describe('FolderPicker', () => {
  it('starts beside the folder that is shown and has the keyboard', async () => {
    const { list, options, marked, place, button } = await setup('/photos/2025');
    expect(document.activeElement).toBe(list());
    expect(place()).toBe('photos');
    expect(options()).toEqual(['2024', '2025']);
    expect(marked()).toBe('2025');
    expect(button().textContent?.trim()).toBe('Open “2025”');
  });

  it('goes in with Enter and up again, and opens the folder the button names', async () => {
    const { api, dialogs, options, marked, place, button, key, settle } = await setup();
    expect(options()).toEqual(['2024', '2025']);
    await key('End', 'Enter');
    expect(place()).toBe('photos › 2025');
    expect(options()).toEqual(['Bergtour', 'Reise']);
    // nothing marked: the folder somebody went into
    expect(marked()).toBeUndefined();
    expect(button().textContent?.trim()).toBe('Open “2025”');
    await key('ArrowDown');
    expect(button().textContent?.trim()).toBe('Open “Bergtour”');
    await key('Backspace');
    expect([place(), marked()]).toEqual(['photos', '2025']);
    await key('ArrowRight', 'r');
    expect(marked()).toBe('Reise');
    button().click();
    await settle();
    expect(dialogs.open()).toBeNull();
    expect(api.photos.calls.at(-1)).toBe('open /photos/2025/Reise');
  });

  it('offers several start folders, none of them chosen beforehand', async () => {
    const { options, place, button, key } = await setup(undefined, ({ library }) => {
      library.state = {
        roots: [ref('/a'), ref('/b')],
        recent: [],
        canPick: false,
        capabilities: { writable: false, canPick: false, canExportToFolder: false },
      };
      library.tree = {};
    });
    expect(place()).toBe('All start folders');
    expect(options()).toEqual(['a', 'b']);
    await key('Home', 'Enter', 'Backspace', 'ArrowDown');
    expect(button().textContent?.trim()).toBe('Open “b”');
  });

  it('Enter opens a folder without subfolders', async () => {
    const { api, el, key } = await setup();
    await key('Home', 'Enter');
    expect(el.textContent).toContain('No subfolders in here.');
    await key('Enter');
    expect(api.photos.calls.at(-1)).toBe('open /photos/2024');
  });

  it('says why a folder cannot be read and tries again', async () => {
    const { api, el, options, key, settle } = await setup(undefined, ({ library }) =>
      library.failList.set('/photos/2025', { code: 'permission_denied', message: 'secret' }),
    );
    await key('End', 'Enter');
    expect(el.querySelector('[role=alert]')?.textContent).toContain('No permission to read this.');
    api.library.failList.clear();
    el.querySelector<HTMLElement>('[role=alert] button')!.click();
    await settle();
    expect(options()).toEqual(['Bergtour', 'Reise']);
  });

  it('closes without opening anything', async () => {
    const { api, dialogs, key } = await setup();
    const before = api.photos.calls.length;
    await key('Escape');
    expect(dialogs.open()).toBeNull();
    expect(api.photos.calls).toHaveLength(before);
  });
});
