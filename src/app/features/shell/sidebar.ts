import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { DEFAULTS, SCHEMA } from '../../core/settings/settings.models';
import { Icon } from '../../shared/icon';
import { FolderTree } from '../library/folder-tree';
import { LibraryStore } from '../library/library.store';
import { ActionButton } from '../../shared/action-button';
import { PopupItem } from '../../shared/menu-list';
import { LayoutStore } from './layout.store';
import { PopupMenu } from './popup-menu';
import { SHELL_TEXTS } from './shell-texts';

const KEY = 'layout.sidebarWidth';
const { min: MIN, max: MAX } = SCHEMA[KEY] as { min: number; max: number };
/** One press of an arrow key on the splitter, and with Shift. */
const STEP = 10;
const LARGE_STEP = 50;

/**
 * The bar at the left: "Open folder" with the start folders used before, the folder tree and the
 * splitter (WAI-ARIA APG "window splitter").
 */
@Component({
  selector: 'app-sidebar',
  imports: [ActionButton, FolderTree, Icon, PopupMenu],
  templateUrl: './sidebar.html',
  styleUrl: './sidebar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[style.width.px]': 'width()' },
})
export class Sidebar {
  private readonly library = inject(LibraryStore);
  private readonly actions = inject(ActionService);
  protected readonly layout = inject(LayoutStore);
  private readonly tree = viewChild.required(FolderTree);
  protected readonly t = SHELL_TEXTS;
  protected readonly min = MIN;
  protected readonly max = MAX;

  /** The width while the splitter is dragged; it becomes the setting at the end. */
  private readonly dragged = signal<number | null>(null);
  protected readonly width = computed(() => this.dragged() ?? this.layout.sidebarWidth());
  private drag: { readonly x: number; readonly width: number } | null = null;

  protected readonly pick = computed(() => this.actions.def('folder.pick')?.label);
  /** Start folders used before (desktop only). */
  protected readonly recent = computed<PopupItem[]>(() =>
    (this.library.state()?.recent ?? []).map(({ id, name, display }) => ({
      key: id,
      label: name,
      detail: display,
      run: () => void this.library.useRecent(id),
    })),
  );

  constructor() {
    // over the grid it is what somebody asked for; beside it the keys stay where they are
    if (this.layout.narrow()) afterNextRender(() => this.tree().focus());
  }

  protected onKey(e: KeyboardEvent): void {
    const step = e.shiftKey ? LARGE_STEP : STEP;
    const to = {
      ArrowLeft: this.width() - step,
      ArrowRight: this.width() + step,
      Home: MIN,
      End: MAX,
    }[e.key];
    if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
    this.layout.setSidebarWidth(to);
    e.preventDefault();
    e.stopPropagation();
  }

  protected onDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.drag = { x: e.clientX, width: this.width() };
  }

  protected onMove(e: PointerEvent): void {
    if (!this.drag) return;
    const width = this.drag.width + e.clientX - this.drag.x;
    this.dragged.set(Math.round(Math.min(MAX, Math.max(MIN, width))));
  }

  protected onUp(): void {
    const width = this.dragged();
    if (width !== null) this.layout.setSidebarWidth(width);
    this.endDrag();
  }

  /** The system took the pointer away: as if nothing had been dragged. */
  protected endDrag(): void {
    this.drag = null;
    this.dragged.set(null);
  }

  protected reset(): void {
    this.layout.setSidebarWidth(DEFAULTS[KEY]);
  }
}
