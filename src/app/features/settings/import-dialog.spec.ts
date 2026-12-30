import { TestBed } from '@angular/core/testing';
import { fakes, tick } from '../../../testing/setup';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { ImportDialog } from './import-dialog';

const content = (over: object = {}) =>
  JSON.stringify({
    format: 'photo-commander-settings',
    version: 1,
    settings: { 'grid.names': false },
    ...over,
  });

describe('ImportDialog', () => {
  let el: HTMLElement;
  afterEach(() => el.remove());

  async function render(host: 'desktop' | 'web' = 'desktop') {
    const api = fakes({ host });
    const store = TestBed.inject(SettingsStore);
    await store.init();
    const dialogs = TestBed.inject(DialogService);
    dialogs.show('importSettings');
    const fixture = TestBed.createComponent(ImportDialog);
    el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    const update = async () => {
      await tick(5);
      await fixture.whenStable();
    };
    await update();
    const input = el.querySelector<HTMLInputElement>('input[type=file]')!;
    const choose = async (text: string, name = 'my settings.json') => {
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File([text], name)],
      });
      input.dispatchEvent(new Event('change'));
      await update();
    };
    const button = (name: string) =>
      [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);
    const alert = () => el.querySelector('[role=alert]')?.textContent?.trim();
    return { ...api, store, dialogs, update, input, choose, button, alert };
  }

  it('asks for a file with the button that has the focus', async () => {
    const { input, button, choose, dialogs } = await render();
    const click = vi.spyOn(input, 'click').mockImplementation(() => undefined);
    expect(document.activeElement).toBe(button('Choose file…'));
    button('Choose file…')!.click();
    expect(click).toHaveBeenCalledTimes(1);
    expect(button('Import')).toBeUndefined();
    // the hidden field must not be a stop for the focus trap of the dialog
    expect(input.closest('app-modal')).toBeNull();
    await choose(content());
    expect(document.activeElement).toBe(button('Import'));
    button('Cancel')!.click();
    expect(dialogs.open()).toBeNull();
  });

  it('asks before it replaces anything', async () => {
    const { choose, button, store, dialogs, update } = await render();
    await choose(content({ settings: { 'grid.names': false, x: 1 } }));
    expect(el.querySelector('[role=alertdialog]')).not.toBeNull();
    const text = el.textContent!;
    expect(text).toContain('“my settings.json”');
    expect(text).toContain('1 setting');
    expect(text).toMatch(/Skipped: 1/);
    expect(store.get('grid.names')).toBe(true);
    button('Import')!.click();
    await update();
    expect(store.get('grid.names')).toBe(false);
    expect(dialogs.open()).toBeNull();
  });

  it('shows the name of a file as text', async () => {
    const { choose } = await render();
    await choose(content(), '<img src=x onerror=alert(1)>.json');
    expect(el.querySelector('img')).toBeNull();
    expect(el.textContent).toContain('<img src=x');
  });

  it('says what is wrong with a file and takes another one', async () => {
    const { choose, button, alert, store, input } = await render();
    await choose('{}');
    expect(alert()).toBe('This is not a settings file of Photo Commander. Nothing was changed.');
    expect(button('Import')).toBeUndefined();
    expect(input.value).toBe('');
    await choose(content({ version: 9 }));
    expect(alert()).toContain('newer version');
    await choose(content());
    expect(alert()).toBeUndefined();
    expect(button('Import')).toBeDefined();
    expect(store.get('grid.names')).toBe(true);
  });

  it('stays open when the shortcuts cannot be written', async () => {
    const { choose, button, alert, keymap, dialogs, update, store } = await render();
    keymap.failSave = { code: 'permission_denied', message: 'x' };
    await choose(content({ keymap: { 'viewer.next': ['n'] } }));
    button('Import')!.click();
    await update();
    expect(alert()).toContain('The shortcuts could not be saved.');
    expect(alert()).toContain('Nothing was changed.');
    expect([dialogs.open(), store.get('grid.names')]).toEqual(['importSettings', true]);
  });

  it('says what happens to the shortcuts', async () => {
    const first = await render('desktop');
    first.keymap.bindings = { 'viewer.prev': ['q'] };
    await first.choose(content({ keymap: { 'viewer.next': ['n'] } }));
    expect(el.textContent).toContain('Your own shortcuts are replaced');
    TestBed.resetTestingModule();
    el.remove();
    const second = await render('web');
    await second.choose(content({ keymap: { 'viewer.next': ['n'] } }));
    expect(el.textContent).toContain('keymap.json');
    expect(el.textContent).not.toContain('Your own shortcuts are replaced');
  });
});
