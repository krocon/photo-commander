import { inject, Injectable } from '@angular/core';
import { ActionService } from '../../core/actions/action.service';

@Injectable({ providedIn: 'root' })
export class MenuService {
  private readonly actions = inject(ActionService);
  /** A menu bar of our own: desktop windows on Windows and Linux; macOS has the native one. */
  readonly htmlBar = this.actions.host === 'desktop' && this.actions.os !== 'mac';

  /** Native menu (macOS desktop) and its clicks; call once at start. */
  start(): void {
    // filled by package W4
  }
}
