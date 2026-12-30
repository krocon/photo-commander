import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { Icon, IconName } from '../../shared/icon';

/** An action as an icon; it is not there while nobody offers the action. */
@Component({
  selector: 'app-action-button',
  imports: [Icon],
  template: `
    @if (actions.available(action())) {
      <button
        type="button"
        class="btn quiet"
        [disabled]="!actions.enabled(action())"
        [title]="title()"
        [attr.aria-label]="label()"
        [attr.aria-pressed]="actions.checked(action())"
        (click)="actions.run(action())"
      >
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
export class ActionButton {
  protected readonly actions = inject(ActionService);
  readonly action = input.required<string>();
  readonly icon = input.required<IconName>();

  protected readonly label = computed(() => this.actions.def(this.action())?.label ?? '');
  protected readonly title = computed(() => {
    const key = this.actions.shortcut(this.action());
    return key ? `${this.label()} (${key})` : this.label();
  });
}
