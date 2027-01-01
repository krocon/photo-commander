import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  untracked,
  viewChild,
} from '@angular/core';
import { ActionService } from './core/actions/action.service';
import { KeyboardDispatcher } from './core/actions/keyboard-dispatcher';
import { BackendStatus } from './core/backend/backend-status';
import { describeFsError } from './core/errors/fs-error';
import { SettingsStore } from './core/settings/settings.store';
import { ThemeService } from './core/theme/theme.service';
import { PhotoGrid } from './features/grid/photo-grid';
import { AboutDialog } from './features/help/about-dialog';
import { ShortcutsDialog } from './features/help/shortcuts-dialog';
import { Inspector } from './features/inspector/inspector';
import { BatchDevelopDialog } from './features/export/batch-develop-dialog';
import { ExportDialog } from './features/export/export-dialog';
import { PresetsDialog } from './features/export/presets-dialog';
import { FolderPicker } from './features/library/folder-picker';
import { LibraryStore } from './features/library/library.store';
import { CommandPalette } from './features/menus/command-palette';
import { ContextMenu } from './features/menus/context-menu';
import { LongPress } from './features/menus/long-press';
import { MenuBar } from './features/menus/menu-bar';
import { MenuService } from './features/menus/menu.service';
import { DeleteVariantDialog } from './features/photos/delete-variant-dialog';
import { RenameVariantDialog } from './features/photos/rename-variant-dialog';
import { ProofingView } from './features/proofing/proofing-view';
import { ImportDialog } from './features/settings/import-dialog';
import { SettingsDialog } from './features/settings/settings-dialog';
import { LayoutStore } from './features/shell/layout.store';
import { SHELL_TEXTS } from './features/shell/shell-texts';
import { Sidebar } from './features/shell/sidebar';
import { StatusBar } from './features/shell/status-bar';
import { Toolbar } from './features/shell/toolbar';
import { ViewActions } from './features/shell/view-actions';
import { CompareView } from './features/viewer/compare-view';
import { CompareStore } from './features/viewer/compare.store';
import { Viewer } from './features/viewer/viewer';
import { ViewerStore } from './features/viewer/viewer.store';
import { DialogService } from './shared/dialog/dialog.service';
import { NoticeService, Notices } from './shared/notices';

/** What still works while the large view covers the grid, besides its own actions. */
const WHILE_VIEWING = new Set([
  'view.grid',
  'view.loupe',
  'view.fullscreen',
  'view.inspector',
  'view.focusMode',
  'photos.compareSelected',
  'editor.toggle',
]);

@Component({
  selector: 'app-root',
  imports: [
    AboutDialog,
    BatchDevelopDialog,
    CommandPalette,
    CompareView,
    ContextMenu,
    DeleteVariantDialog,
    ExportDialog,
    FolderPicker,
    ImportDialog,
    Inspector,
    MenuBar,
    Notices,
    PhotoGrid,
    PresetsDialog,
    ProofingView,
    RenameVariantDialog,
    SettingsDialog,
    ShortcutsDialog,
    Sidebar,
    StatusBar,
    Toolbar,
    Viewer,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[class.viewing]': 'viewer.open()',
    '[class.narrow]': 'layout.narrow()',
  },
})
export class App {
  protected readonly dialogs = inject(DialogService);
  protected readonly viewer = inject(ViewerStore);
  protected readonly compare = inject(CompareStore);
  protected readonly layout = inject(LayoutStore);
  protected readonly status = inject(BackendStatus);
  protected readonly t = SHELL_TEXTS;
  /** Windows and Linux desktop; macOS has the native menu bar, a browser its own. */
  protected readonly htmlMenu = inject(MenuService).htmlBar;
  /** True when opened at the isolated Unraid client proofing URL (`/proofing`, `A88`). */
  protected readonly proofingMode: boolean;

  private readonly actions = inject(ActionService);
  private readonly grid = viewChild(PhotoGrid);

  constructor() {
    const doc = inject(DOCUMENT);
    const pathname = doc.defaultView?.location?.pathname ?? '/';
    this.proofingMode = pathname === '/proofing' || pathname.startsWith('/proofing/');
    if (this.proofingMode) return;

    const library = inject(LibraryStore);
    const settings = inject(SettingsStore);
    // the folder of the last session is a setting
    void settings.init().then(() => library.init());
    inject(ThemeService).start();
    this.listenToKeys();
    this.actions.setGate((def) => {
      if (!this.viewer.open()) return def.context !== 'viewer';
      return (
        def.context === 'viewer' ||
        WHILE_VIEWING.has(def.id) ||
        def.group === 'app' ||
        def.group === 'photo' ||
        def.group === 'tagging' ||
        def.group === 'editor'
      );
    });
    inject(ViewActions).register();
    void this.actions.loadOverrides();
    inject(MenuService).start();
    this.status.start(inject(DestroyRef));

    // the grid shows why a folder cannot be read; a folder that was not taken has no other place
    const notices = inject(NoticeService);
    effect(() => {
      const error = library.error();
      if (error) untracked(() => notices.show(describeFsError(error), 'error'));
    });
  }

  /** The one keyboard listener (A33): a dialog owns all keys, else large view › tree › grid. */
  private listenToKeys(): void {
    const doc = inject(DOCUMENT);
    const dispatcher = inject(KeyboardDispatcher);
    dispatcher.setContextProvider((target) => {
      if (this.dialogs.open() !== null) return null;
      if (this.compare.open()) return ['global'];
      if (this.viewer.open()) return ['viewer', 'global'];
      if (target?.closest('[role="tree"]')) return ['tree', 'global'];
      // nothing has the focus (a click beside everything): the keys are meant for the grid
      if (target?.closest('app-photo-grid') || target === doc.body) return ['grid', 'global'];
      return ['global'];
    });
    dispatcher.setFallback('grid', (e) => this.gridKey(e));
    dispatcher.attach(doc);
    inject(LongPress).attach(doc);
  }

  /** The keys of the table reach it from anywhere. */
  private gridKey(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    return this.grid()?.takeKey(e) ?? false;
  }
}
