import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { AboutApi } from '../../core/about/about-api';
import { AppInfo } from '../../core/about/about.models';
import { HOST } from '../../core/backend/host';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { HELP_TEXTS } from './help-texts';

/** Rust's `std::env::consts::OS` as the systems call themselves. */
const OS_NAMES: Readonly<Record<string, string>> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};

/** From comic-commander-tauri `features/menus/about-dialog.ts`. */
@Component({
  selector: 'app-about-dialog',
  imports: [Modal],
  templateUrl: './about-dialog.html',
  styleUrl: './about-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AboutDialog {
  protected readonly dialogs = inject(DialogService);
  protected readonly t = HELP_TEXTS;
  protected readonly repo = 'https://github.com/krocon/photo-commander';
  /** In the desktop window a link would replace the app: there the address is text. */
  protected readonly link = inject(HOST) === 'web';
  protected readonly info = signal<AppInfo | null>(null);
  protected readonly platform = computed(() => {
    const info = this.info();
    return info ? `${OS_NAMES[info.os] ?? info.os} · ${info.arch}` : '–';
  });

  constructor() {
    inject(AboutApi)
      .appInfo()
      .then((info) => this.info.set(info))
      // everything else in here is known without the backend
      .catch(() => undefined);
  }
}
