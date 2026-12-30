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
import { Icon, IconName } from '../../shared/icon';
import { MenuList, PopupAction, PopupItem } from '../../shared/menu-list';

/**
 * A button with a menu (WAI-ARIA APG "menu button"): Enter, Space, ↓ open it, Esc and Tab close
 * it. The focus goes back where it was, so a menu opened with the mouse does not take the keys
 * away from the grid.
 */
@Component({
  selector: 'app-popup-menu',
  imports: [Icon, MenuList],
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
  private readonly list = viewChild(MenuList);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  /** Where the focus was before the menu. */
  private before: HTMLElement | null = null;

  protected toggle(): void {
    if (this.open()) this.close();
    else this.show('first');
  }

  protected show(at: 'first' | 'last'): void {
    const active = this.doc.activeElement;
    this.before = active instanceof HTMLElement && active !== this.doc.body ? active : null;
    this.open.set(true);
    afterNextRender(() => this.list()?.focus(at), { injector: this.injector });
  }

  protected choose(item: PopupAction): void {
    // first the focus: an action may want it somewhere else
    this.close();
    item.run();
  }

  protected leave(key: 'Escape' | 'Tab'): void {
    if (key === 'Escape') return this.close();
    // on from the button, not from an entry that is about to go
    this.button().nativeElement.focus();
    this.open.set(false);
  }

  protected onButtonKey(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown') this.show('first');
    else if (e.key === 'ArrowUp') this.show('last');
    else return;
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
}
