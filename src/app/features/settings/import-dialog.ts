import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  inject,
  Injector,
  signal,
} from '@angular/core';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { SETTINGS_TEXTS } from './settings-texts';
import { ImportPlan, SettingsTransfer } from './settings-transfer';

/**
 * Import of settings (A43): choose a file, see what would happen, say yes. A web view opens its
 * file dialog only for a click in the page, so an action that comes from the native menu cannot
 * open it itself – hence the button.
 */
@Component({
  selector: 'app-import-dialog',
  imports: [Modal],
  templateUrl: './import-dialog.html',
  styleUrl: './import-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ImportDialog {
  protected readonly dialogs = inject(DialogService);
  private readonly transfer = inject(SettingsTransfer);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly t = SETTINGS_TEXTS;

  protected readonly plan = signal<ImportPlan | null>(null);
  protected readonly error = signal('');
  private busy = false;

  protected async onFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    // the same file can be chosen once more
    input.value = '';
    if (!file) return;
    const found = await this.transfer.read(file);
    if (typeof found === 'string') {
      this.fail(this.t.transfer.problems[found]);
      return;
    }
    this.error.set('');
    this.plan.set(found);
    this.focusPrimary();
  }

  protected async apply(plan: ImportPlan): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const error = await this.transfer.apply(plan);
    this.busy = false;
    if (error === null) this.dialogs.close();
    else this.fail(error);
  }

  /** Back to the start: another file can be chosen. */
  private fail(why: string): void {
    this.plan.set(null);
    this.error.set(`${why} ${this.t.transfer.unchanged}`);
    this.focusPrimary();
  }

  /** The button that had the focus may be gone. */
  private focusPrimary(): void {
    afterNextRender(() => this.host.querySelector<HTMLElement>('.btn.primary')?.focus(), {
      injector: this.injector,
    });
  }
}
