import { DOCUMENT } from '@angular/common';
import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  untracked,
  viewChild,
} from '@angular/core';
import { MenuList, PopupAction } from '../../shared/menu-list';
import { byKeyboard, ContextMenuService, MenuAnchor } from './context-menu.service';

interface Size {
  readonly width: number;
  readonly height: number;
}

/** Between the menu and the edge of the window (px). */
const MARGIN = 8;

/** Below the anchor, else above it, else as far up as needed. */
export function placeMenu(at: MenuAnchor, menu: Size, window: Size): { x: number; y: number } {
  const x = Math.max(MARGIN, Math.min(at.x, window.width - menu.width - MARGIN));
  const lowest = window.height - menu.height - MARGIN;
  if (at.bottom <= lowest) return { x, y: at.bottom };
  const above = at.top - menu.height;
  return { x, y: above >= MARGIN ? above : Math.max(MARGIN, lowest) };
}

/**
 * Shows the menu of {@link ContextMenuService} (A45), once in the root component. While it is open
 * it covers the app: a click beside it only closes it – it must not zoom the photo or open a
 * folder below. Another right click opens the menu of what is there.
 */
@Component({
  selector: 'app-context-menu',
  imports: [MenuList],
  template: `
    @if (menus.open(); as menu) {
      <app-menu-list
        [label]="menu.label"
        [items]="items()"
        (chosen)="choose($event)"
        (left)="menus.close()"
      />
    }
  `,
  styleUrl: './context-menu.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.open]': 'menus.open() !== null',
    '(click)': 'beside($event) && menus.close()',
    '(wheel)': 'beside($event) && menus.close()',
    '(contextmenu)': 'another($event)',
    '(window:resize)': 'menus.close()',
    '(window:blur)': 'menus.close()',
  },
})
export class ContextMenu {
  protected readonly menus = inject(ContextMenuService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly doc = inject(DOCUMENT);
  private readonly list = viewChild(MenuList);
  private readonly box = viewChild(MenuList, { read: ElementRef<HTMLElement> });
  protected readonly items = computed(() => this.menus.open()?.items() ?? []);

  constructor() {
    afterRenderEffect(() => {
      const menu = this.menus.open();
      const list = this.list();
      const box = this.box()?.nativeElement as HTMLElement | undefined;
      if (!menu || !list || !box) return;
      untracked(() => {
        const { innerWidth: width, innerHeight: height } = this.doc.defaultView!;
        const { x, y } = placeMenu(menu.anchor, box.getBoundingClientRect(), { width, height });
        box.style.left = `${x}px`;
        box.style.top = `${y}px`;
        list.focus(menu.keyboard ? 'first' : 'list');
      });
    });
  }

  protected choose(item: PopupAction): void {
    // first the focus: an action may want it somewhere else
    this.menus.close();
    item.run();
  }

  protected beside(e: Event): boolean {
    return e.target === this.host;
  }

  protected another(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (!this.beside(e) || byKeyboard(e)) return;
    const { clientX, clientY } = e;
    const below = this.doc
      .elementsFromPoint(clientX, clientY)
      .find((el) => !this.host.contains(el));
    this.menus.close();
    const init = { clientX, clientY, button: 2, bubbles: true, cancelable: true };
    below?.dispatchEvent(new MouseEvent('contextmenu', init));
  }
}
