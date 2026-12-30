import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  Injector,
  signal,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { Icon } from '../../shared/icon';
import { ViewerStore } from '../viewer/viewer.store';
import { isRadio, ResolvedAction } from './menu-model';
import { MenuService } from './menu.service';
import { MENUS_TEXTS } from './menus-texts';

/**
 * The menu bar of Windows and Linux (WAI-ARIA APG "menubar"): ←/→ between the menus, ↓/↑/Enter/
 * Space open one, ↑/↓/Home/End inside, Enter/Space choose, Esc closes. `F10` enters the bar;
 * leaving it gives the focus back. From comic-commander-tauri `features/menus/menu-bar.ts`.
 */
@Component({
  selector: 'app-menu-bar',
  imports: [Icon],
  templateUrl: './menu-bar.html',
  styleUrl: './menu-bar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:pointerdown)': 'onDocumentPointer($event)',
    '(focusin)': 'remember($event)',
  },
})
export class MenuBar {
  protected readonly menus = inject(MenuService).menus;
  private readonly actions = inject(ActionService);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly t = MENUS_TEXTS;

  protected readonly open = signal<number | null>(null);
  /** The one menu name in the tab order. */
  protected readonly current = signal(0);
  protected readonly items = computed(() => {
    const i = this.open();
    return i === null ? [] : (this.menus()[i]?.items ?? []);
  });
  /** Where the focus was before the bar. */
  private before: HTMLElement | null = null;

  constructor() {
    const viewer = inject(ViewerStore);
    this.actions.register(
      'app.focusMenu',
      // the large view covers the bar
      { run: () => this.focusTop(0), enabled: () => !viewer.open() },
      inject(DestroyRef),
    );
  }

  /** A click moves the focus before it is a click, so this is the only moment to ask. */
  protected remember(e: FocusEvent): void {
    const from = e.relatedTarget;
    if (from instanceof HTMLElement && !this.host.contains(from)) this.before = from;
  }

  protected toggle(i: number): void {
    if (this.open() === i) this.closeMenu();
    else this.openMenu(i);
  }

  protected hover(i: number): void {
    if (this.open() !== null && this.open() !== i) this.openMenu(i);
  }

  protected role(item: ResolvedAction): string {
    if (item.checked === undefined) return 'menuitem';
    return isRadio(item.id) ? 'menuitemradio' : 'menuitemcheckbox';
  }

  protected choose(item: ResolvedAction): void {
    if (!item.enabled) return;
    // first the focus: the action starts from where the keyboard was
    this.leave();
    this.actions.run(item.id);
  }

  protected onTopKey(e: KeyboardEvent, i: number): void {
    switch (e.key) {
      case 'ArrowRight':
        this.focusTop(i + 1);
        break;
      case 'ArrowLeft':
        this.focusTop(i - 1);
        break;
      case 'ArrowDown':
      case 'Enter':
      case ' ':
        this.openMenu(i);
        break;
      case 'ArrowUp':
        this.openMenu(i, -1);
        break;
      case 'Home':
        this.focusTop(0);
        break;
      case 'End':
        this.focusTop(-1);
        break;
      case 'Escape':
      case 'F10':
        this.leave();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  protected onMenuKey(e: KeyboardEvent): void {
    const list = this.itemElements();
    const at = list.indexOf(e.target as HTMLElement);
    const menu = this.open() ?? 0;
    switch (e.key) {
      case 'ArrowDown':
        list[(at + 1) % list.length]?.focus();
        break;
      case 'ArrowUp':
        list.at(at - 1)?.focus();
        break;
      case 'Home':
        list[0]?.focus();
        break;
      case 'End':
        list.at(-1)?.focus();
        break;
      case 'ArrowRight':
        this.openMenu(menu + 1);
        break;
      case 'ArrowLeft':
        this.openMenu(menu - 1);
        break;
      case 'Enter':
      case ' ':
        list[at]?.click();
        break;
      case 'Escape':
        this.closeMenu();
        break;
      case 'F10':
        this.leave();
        break;
      case 'Tab':
        this.open.set(null);
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  protected onDocumentPointer(e: PointerEvent): void {
    if (this.open() !== null && !this.host.contains(e.target as Node)) this.open.set(null);
  }

  private wrap(i: number): number {
    const n = this.menus().length;
    return (i + n) % n;
  }

  private focusTop(i: number): void {
    const k = this.wrap(i);
    this.current.set(k);
    this.host.querySelectorAll<HTMLElement>('.top > button')[k]?.focus();
  }

  private openMenu(i: number, item: 0 | -1 = 0): void {
    const k = this.wrap(i);
    this.open.set(k);
    this.current.set(k);
    afterNextRender(() => this.itemElements().at(item)?.focus(), { injector: this.injector });
  }

  /** Back to the name of the menu. */
  private closeMenu(): void {
    this.open.set(null);
    this.focusTop(this.current());
  }

  private leave(): void {
    this.open.set(null);
    const { before } = this;
    this.before = null;
    if (before?.isConnected) before.focus();
    else (this.host.ownerDocument.activeElement as HTMLElement | null)?.blur();
  }

  private itemElements(): HTMLElement[] {
    return [...this.host.querySelectorAll<HTMLElement>('.menu [tabindex]')];
  }
}
