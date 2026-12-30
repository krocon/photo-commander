import {
  afterEveryRender,
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  Injectable,
  viewChild,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { Icon } from '../../shared/icon';
import { FORMAT_FILTERS } from '../photos/photo-filter';
import { PhotosStore } from '../photos/photos.store';
import { ActionButton } from '../../shared/action-button';
import { actionItem, PopupItem } from '../../shared/menu-list';
import { NoticeService } from '../../shared/notices';
import { Breadcrumbs } from './breadcrumbs';
import { LayoutStore } from './layout.store';
import { PopupMenu } from './popup-menu';
import { SHELL_TEXTS } from './shell-texts';

/**
 * The last request for the search field that was answered. Outlives the toolbar: leaving the
 * focus mode must not answer an old one again.
 */
@Injectable({ providedIn: 'root' })
export class SearchFocus {
  answered = 0;
}

/**
 * The bar at the top. Its buttons run actions of the catalog; they are one tab stop (WAI-ARIA APG
 * "toolbar": ←/→/Home/End move between them), the search field is another one.
 */
@Component({
  selector: 'app-toolbar',
  imports: [ActionButton, Breadcrumbs, Icon, PopupMenu],
  templateUrl: './toolbar.html',
  styleUrl: './toolbar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Toolbar {
  private readonly actions = inject(ActionService);
  protected readonly photos = inject(PhotosStore);
  protected readonly layout = inject(LayoutStore);
  private readonly notices = inject(NoticeService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  protected readonly t = SHELL_TEXTS;

  protected readonly searchKey = computed(() => this.actions.shortcut('photos.filter'));
  protected readonly fullscreen = computed(() => this.actions.checked('view.fullscreen') === true);

  protected readonly formats = computed<PopupItem[]>(() =>
    FORMAT_FILTERS.map((f) => actionItem(this.actions, `photos.format.${f}`, true)),
  );
  protected readonly sorts = computed<PopupItem[]>(() => [
    ...(['name', 'taken', 'modified', 'size'] as const).map((by) =>
      actionItem(this.actions, `photos.sort.${by}`, true),
    ),
    null,
    actionItem(this.actions, 'photos.sort.desc'),
  ]);
  /** A narrow window: everything that has no room in the row. */
  protected readonly more = computed<PopupItem[]>(() => {
    const items = (...ids: string[]) => ids.map((id) => actionItem(this.actions, id));
    return [
      ...items('folder.forward', 'folder.up', 'folder.toggleRecursive', 'folder.rescan'),
      null,
      ...this.formats(),
      null,
      ...this.sorts(),
      null,
      ...items('view.loupe', 'view.inspector', 'view.fit', 'view.fullscreen'),
      null,
      ...items('app.shortcuts', 'app.settings', 'app.exportSettings', 'app.importSettings'),
      ...items('app.about'),
    ];
  });

  /** A browser has no menu bar. */
  protected readonly inBrowser = this.actions.host === 'web';
  /** What only a key would reach there; the other functions have a button. */
  protected readonly rest = computed<PopupItem[]>(() => {
    const items = (...ids: string[]) => ids.map((id) => actionItem(this.actions, id));
    return [
      ...items('folder.rescan'),
      null,
      { ...actionItem(this.actions, 'view.focusMode'), run: () => this.hidePanels() },
      ...items('app.palette'),
      null,
      ...items('app.exportSettings', 'app.importSettings'),
      null,
      ...items('app.about'),
    ];
  });

  /** The button that `Tab` reaches. */
  private stop: HTMLElement | null = null;

  constructor() {
    const focus = inject(SearchFocus);
    // after the text is in the field: the caret goes behind a digit that started the search
    afterRenderEffect(() => {
      const requests = this.layout.searchRequests();
      if (requests === focus.answered) return;
      focus.answered = requests;
      const field = this.field().nativeElement;
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    });
    afterEveryRender(() => this.keepOneStop());
  }

  protected onInput(e: Event): void {
    this.photos.query.set((e.target as HTMLInputElement).value);
  }

  protected onFieldKey(e: KeyboardEvent): void {
    // Enter and Esc belong to the input method while it composes
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'Enter') this.layout.focusGrid();
    else if (e.key !== 'Escape') return;
    else if (this.photos.query()) this.clear();
    else this.layout.focusGrid();
    e.preventDefault();
    e.stopPropagation();
  }

  protected clearByButton(): void {
    this.clear();
    this.field().nativeElement.focus();
  }

  /** The cursor stays on the hit it is on; the format filter is none of the field's business. */
  private clear(): void {
    const key = this.photos.cursor();
    if (key !== null) this.photos.setCursor(key);
    this.photos.query.set('');
  }

  /** A click does not take the keys away from the grid. */
  protected onMouseDown(e: MouseEvent): void {
    if ((e.target as Element).closest('button')) e.preventDefault();
  }

  protected onFocusIn(e: Event): void {
    const button = e.target as HTMLElement;
    if (!this.buttons().includes(button)) return;
    this.stop = button;
    this.keepOneStop();
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const buttons = this.buttons();
    const at = buttons.indexOf(e.target as HTMLElement);
    if (at < 0) return;
    const to = {
      ArrowLeft: Math.max(0, at - 1),
      ArrowRight: Math.min(buttons.length - 1, at + 1),
      Home: 0,
      End: buttons.length - 1,
    }[e.key];
    if (to === undefined) return;
    buttons[to].focus();
    e.preventDefault();
    e.stopPropagation();
  }

  /** This bar goes, too: somebody who never used the key has to know the way back. */
  private hidePanels(): void {
    this.actions.run('view.focusMode');
    this.notices.show(this.t.panelsHidden(this.actions.shortcut('view.focusMode')));
  }

  private keepOneStop(): void {
    const buttons = this.buttons();
    if (!this.stop || !buttons.includes(this.stop)) this.stop = buttons[0] ?? null;
    for (const button of buttons) {
      const index = button === this.stop ? 0 : -1;
      if (button.tabIndex !== index || !button.hasAttribute('tabindex')) button.tabIndex = index;
    }
  }

  private buttons(): HTMLElement[] {
    return [...this.host.nativeElement.querySelectorAll<HTMLElement>('button:not(.clear)')];
  }
}
