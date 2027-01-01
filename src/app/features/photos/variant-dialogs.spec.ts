import { TestBed } from '@angular/core/testing';
import { photo, variantPhoto } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { DialogService } from '../../shared/dialog/dialog.service';
import { DeleteVariantDialog } from './delete-variant-dialog';
import { PhotosStore } from './photos.store';
import { RenameVariantDialog } from './rename-variant-dialog';

describe('Variant dialogs', () => {
  const mounted: HTMLElement[] = [];
  afterEach(() => mounted.splice(0).forEach((el) => el.remove()));

  async function setupVariant(label?: string) {
    const api = fakes({ host: 'desktop' });
    const base = photo('DSC01510.ARW');
    const v01 = variantPhoto(base, '01', label ? { variantLabel: label } : {});
    await openWith(api.photos, [base, v01]);
    const store = TestBed.inject(PhotosStore);
    store.setCursor(v01.id);
    const dialogs = TestBed.inject(DialogService);
    return { api, base, v01, store, dialogs };
  }

  it('RenameVariantDialog pre-fills the label, renames in place and closes', async () => {
    const { api, v01, store, dialogs } = await setupVariant('Old name');
    dialogs.show('renameVariant');
    const fixture = TestBed.createComponent(RenameVariantDialog);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    mounted.push(el);
    await fixture.whenStable();

    const input = el.querySelector<HTMLInputElement>('#pc-variant-label')!;
    expect(input.value).toBe('Old name');
    expect(el.querySelector('label[for="pc-variant-label"]')).not.toBeNull();
    expect(document.activeElement).toBe(input);

    input.value = 'S/W 16:9';
    input.dispatchEvent(new Event('input'));
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.renameCalls).toEqual([
      { scanId: 'scan-1', photoId: v01.id, label: 'S/W 16:9' },
    ]);
    expect(store.variantLabelOf(v01)).toBe('S/W 16:9');
    expect(dialogs.open()).toBeNull();
  });

  it('DeleteVariantDialog reassures that originals remain untouched and focuses Cancel by default', async () => {
    const { api, base, v01, store, dialogs } = await setupVariant('B&W');
    dialogs.show('deleteVariant');
    const fixture = TestBed.createComponent(DeleteVariantDialog);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    mounted.push(el);
    await fixture.whenStable();

    const dialog = el.querySelector('[role=alertdialog]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('DSC01510.ARW');
    expect(dialog.textContent).toContain('Only the sidecar file will be deleted.');
    expect(dialog.textContent).toContain('The original photo remains untouched.');

    const buttons = [...el.querySelectorAll<HTMLButtonElement>('.buttons button')];
    // Safe Cancel button receives initial focus
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons[0].textContent?.trim()).toBe('Cancel');

    buttons[1].click();
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.deleteCalls).toEqual([{ scanId: 'scan-1', photoId: v01.id }]);
    expect(store.visible().map((p) => p.id)).toEqual([base.id]);
    expect(store.cursor()).toBe(base.id);
    expect(dialogs.open()).toBeNull();
  });
});
