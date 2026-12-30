import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import { ActionService } from '../core/actions/action.service';
import { Icon } from './icon';

export interface PopupAction {
  readonly key: string;
  readonly label: string;
  /** A second line, smaller. */
  readonly detail?: string;
  readonly shortcut?: string;
  /** `undefined`: a plain command, neither on nor off. */
  readonly checked?: boolean;
  /** One of several instead of on or off. */
  readonly radio?: boolean;
  readonly disabled?: boolean;
  run(): void;
}

/** `null` = a line between two groups. */
export type PopupItem = PopupAction | null;

/** An action of the catalog as an entry; reads signals. */
export function actionItem(actions: ActionService, id: string, radio = false): PopupAction {
  return {
    key: id,
    label: actions.def(id)?.label ?? id,
    shortcut: actions.shortcut(id),
    checked: actions.checked(id),
    radio,
    disabled: !actions.enabled(id),
    run: () => actions.run(id),
  };
}

/**
 * The entries of a menu with their keys (WAI-ARIA APG "menu"): ↑/↓/Home/End move, Enter and Space
 * choose. Whoever shows it closes it: first the focus goes back, then the entry runs – an action
 * may want the focus somewhere else. Keys as in comic-commander-tauri `features/menus/menu-bar.ts`.
 */
@Component({
  selector: 'app-menu-list',
  imports: [Icon],
  templateUrl: './menu-list.html',
  styleUrl: './menu-list.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MenuList {
  readonly label = input.required<string>();
  readonly items = input.required<readonly PopupItem[]>();
  readonly chosen = output<PopupAction>();
  /** `Esc` or `Tab`: away without choosing. */
  readonly left = output<'Escape' | 'Tab'>();

  private readonly list = viewChild.required<ElementRef<HTMLElement>>('list');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly actions = computed(() => this.items().filter((item) => item !== null));

  /** `list`: the keys work, but no entry is marked yet. */
  focus(at: 'first' | 'last' | 'list'): void {
    const target =
      at === 'list' ? this.list().nativeElement : this.entries().at(at === 'first' ? 0 : -1);
    target?.focus({ preventScroll: true });
  }

  protected role(item: PopupAction): string {
    if (item.checked === undefined) return 'menuitem';
    return item.radio ? 'menuitemradio' : 'menuitemcheckbox';
  }

  protected choose(item: PopupAction | undefined): void {
    if (item && !item.disabled) this.chosen.emit(item);
  }

  protected onKey(e: KeyboardEvent): void {
    const entries = this.entries();
    const at = entries.indexOf(e.target as HTMLElement);
    switch (e.key) {
      case 'ArrowDown':
        entries[(at + 1) % entries.length]?.focus();
        break;
      case 'ArrowUp':
        entries.at(at <= 0 ? -1 : at - 1)?.focus();
        break;
      case 'Home':
        entries[0]?.focus();
        break;
      case 'End':
        entries.at(-1)?.focus();
        break;
      case 'Enter':
      case ' ':
        this.choose(this.actions()[at]);
        break;
      case 'Escape':
        this.left.emit('Escape');
        break;
      case 'Tab':
        // the browser goes on from where the focus is put now
        this.left.emit('Tab');
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private entries(): HTMLElement[] {
    return [...this.host.nativeElement.querySelectorAll<HTMLElement>('li[tabindex]')];
  }
}
