import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  inject,
  Injector,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { Icon, IconName } from '../../shared/icon';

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
 * A button with a menu (WAI-ARIA APG "menu button"): Enter, Space, ↓ open it, ↑/↓/Home/End move,
 * Enter and Space choose, Esc and Tab close. The focus goes back where it was, so a menu opened
 * with the mouse does not take the keys away from the grid. Keys as in comic-commander-tauri
 * `features/menus/menu-bar.ts`.
 */
@Component({
  selector: 'app-popup-menu',
  imports: [Icon],
  templateUrl: './popup-menu.html',
  styleUrl: './popup-menu.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.end]': "place() === 'end'",
    '[class.container]': "place() === 'container'",
    '(document:pointerdown)': 'onPointer($event)',
  },
})
export class PopupMenu {
  /** The name of the button and of the menu. */
  readonly label = input.required<string>();
  readonly icon = input.required<IconName>();
  /** Beside the icon as long as there is room. */
  readonly text = input('');
  /** Something else than usual is chosen. */
  readonly marked = input(false);
  /** `container`: below the next positioned element around the button. */
  readonly place = input<'start' | 'end' | 'container'>('start');
  readonly items = input.required<readonly PopupItem[]>();

  protected readonly open = signal(false);
  private readonly button = viewChild.required<ElementRef<HTMLButtonElement>>('button');
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  /** Where the focus was before the menu. */
  private before: HTMLElement | null = null;

  protected role(item: PopupAction): string {
    if (item.checked === undefined) return 'menuitem';
    return item.radio ? 'menuitemradio' : 'menuitemcheckbox';
  }

  protected toggle(): void {
    if (this.open()) this.close();
    else this.show('first');
  }

  protected show(at: 'first' | 'last'): void {
    const active = this.doc.activeElement;
    this.before = active instanceof HTMLElement && active !== this.doc.body ? active : null;
    this.open.set(true);
    afterNextRender(
      () =>
        this.entries()
          .at(at === 'first' ? 0 : -1)
          ?.focus({ preventScroll: true }),
      { injector: this.injector },
    );
  }

  protected choose(item: PopupAction): void {
    if (item.disabled) return;
    // first the focus: an action may want it somewhere else
    this.close();
    item.run();
  }

  protected onButtonKey(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown') this.show('first');
    else if (e.key === 'ArrowUp') this.show('last');
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  protected onMenuKey(e: KeyboardEvent): void {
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
      case ' ': {
        const item = this.items().filter((i) => i !== null)[at];
        if (item) this.choose(item);
        break;
      }
      case 'Escape':
        this.close();
        break;
      case 'Tab':
        // on from the button, not from an entry that is about to go
        this.button().nativeElement.focus();
        this.open.set(false);
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  protected onPointer(e: Event): void {
    if (this.open() && !this.host.nativeElement.contains(e.target as Node)) this.open.set(false);
  }

  private close(): void {
    this.open.set(false);
    const back = this.before?.isConnected ? this.before : this.button().nativeElement;
    this.before = null;
    back.focus({ preventScroll: true });
  }

  private entries(): HTMLElement[] {
    return [...this.host.nativeElement.querySelectorAll<HTMLElement>('[role="menu"] [tabindex]')];
  }
}
