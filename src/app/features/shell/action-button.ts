import { computed, Directive, inject, input } from '@angular/core';
import { ActionService } from '../../core/actions/action.service';

/** `Back (Alt+←)`: what an action is called where it is a button with an icon. */
export function actionTitle(actions: ActionService, id: string): string {
  const label = actions.def(id)?.label ?? id;
  const shortcut = actions.shortcut(id);
  return shortcut ? `${label} (${shortcut})` : label;
}

/**
 * A button that runs an action of the catalog (A33): name, shortcut, pressed and enabled come
 * from there. An action that is not possible now keeps its button focusable (`aria-disabled`) –
 * a browser drops the keys of a focused button that becomes `disabled`, as "Back" does after the
 * last step.
 */
@Directive({
  selector: 'button[appAction]',
  host: {
    '[attr.title]': 'title()',
    '[attr.aria-label]': 'title()',
    '[attr.aria-pressed]': 'pressed()',
    '[attr.aria-disabled]': 'enabled() ? null : true',
    '(click)': 'run()',
  },
})
export class ActionButton {
  readonly appAction = input.required<string>();
  private readonly actions = inject(ActionService);
  protected readonly title = computed(() => actionTitle(this.actions, this.appAction()));
  protected readonly pressed = computed(() => this.actions.checked(this.appAction()) ?? null);
  protected readonly enabled = computed(() => this.actions.enabled(this.appAction()));

  protected run(): void {
    this.actions.run(this.appAction());
  }
}
