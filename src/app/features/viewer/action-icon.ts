import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { ActionButton } from '../../shared/action-button';
import { Icon, IconName } from '../../shared/icon';

/** An action as an icon; it is not there while nobody offers the action. */
@Component({
  selector: 'app-action-icon',
  imports: [ActionButton, Icon],
  template: `
    @if (actions.available(action())) {
      <button type="button" class="btn quiet" [appAction]="action()">
        <app-icon [name]="icon()" />
      </button>
    }
  `,
  styles: `
    :host {
      display: contents;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ActionIcon {
  protected readonly actions = inject(ActionService);
  readonly action = input.required<string>();
  readonly icon = input.required<IconName>();
}
