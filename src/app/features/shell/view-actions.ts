import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';
import { ActionHandler, ActionService } from '../../core/actions/action.service';
import { startDownload } from '../../core/download';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import { FullscreenService } from '../../core/fullscreen';
import { MenuApi } from '../../core/menu/menu-api';
import { ImagesApi } from '../../core/photos/images-api';
import { PhotosApi } from '../../core/photos/photos-api';
import { DEFAULTS, SettingsValues } from '../../core/settings/settings.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import { COLOR_LABELS, RATINGS } from '../../core/sidecar/sidecar.models';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { DialogKind, DialogService } from '../../shared/dialog/dialog.service';
import { NoticeService } from '../../shared/notices';
import { EDITOR_TEXTS } from '../editor/editor-texts';
import { EditorStore } from '../editor/editor.store';
import { EditClipboardStore } from '../export/edit-clipboard.store';
import { nextTileWidth } from '../grid/tile-size';
import { LibraryStore } from '../library/library.store';
import { FormatFilter } from '../photos/photo-filter';
import { PhotosStore } from '../photos/photos.store';
import { PortraitQualityStore } from '../photos/portrait-quality.store';
import { SelectionStore } from '../photos/selection.store';
import { SettingsTransfer } from '../settings/settings-transfer';
import { CompareStore, MAX_COMPARE_PHOTOS } from '../viewer/compare.store';
import { ViewerStore } from '../viewer/viewer.store';
import { copyAndTell } from './copy-path';
import { escStep } from './esc-step';
import { LayoutStore } from './layout.store';
import { SHELL_TEXTS } from './shell-texts';

type BoolSetting = {
  [K in keyof SettingsValues]: SettingsValues[K] extends boolean ? K : never;
}[keyof SettingsValues];

const SORTS = ['name', 'taken', 'modified', 'size', 'rating'] as const;
const FORMATS: readonly FormatFilter[] = ['all', 'jpeg', 'raw', 'other'];

/**
 * What the actions of the contexts `global` do (A33); the tree, grid and large view register their
 * own. Buttons, menus, keys and the palette all come through here. Registered once by the root
 * component.
 */
@Injectable({ providedIn: 'root' })
export class ViewActions {
  private readonly actions = inject(ActionService);
  private readonly settings = inject(SettingsStore);
  private readonly library = inject(LibraryStore);
  private readonly photos = inject(PhotosStore);
  private readonly quality = inject(PortraitQualityStore);
  private readonly selection = inject(SelectionStore);
  private readonly viewer = inject(ViewerStore);
  private readonly compare = inject(CompareStore);
  private readonly editor = inject(EditorStore);
  private readonly clipboard = inject(EditClipboardStore);
  private readonly sidecarApi = inject(SidecarApi);
  private readonly layout = inject(LayoutStore);
  private readonly fullscreen = inject(FullscreenService);
  private readonly dialogs = inject(DialogService);
  private readonly notices = inject(NoticeService);
  private readonly photosApi = inject(PhotosApi);
  private readonly images = inject(ImagesApi);
  private readonly menu = inject(MenuApi);
  private readonly transfer = inject(SettingsTransfer);
  private readonly doc = inject(DOCUMENT);
  private done = false;

  register(): void {
    if (this.done) return;
    this.done = true;
    const { library, photos, selection, viewer, layout, settings, fullscreen } = this;
    const canWritePhoto = () =>
      library.writable() && photos.currentPhoto() !== null && photos.opened() !== null;
    const canWriteVariant = () => {
      const p = photos.currentPhoto();
      return library.writable() && p !== null && p.variant !== null && photos.opened() !== null;
    };
    this.actions.registerAll({
      'folder.pick': { run: () => void this.pickFolder() },
      'folder.up': { run: () => void library.up(), enabled: library.canUp },
      'folder.back': { run: () => void library.back(), enabled: library.canBack },
      'folder.forward': { run: () => void library.forward(), enabled: library.canForward },
      'folder.toggleRecursive': {
        run: () => void library.toggleRecursive(),
        checked: library.recursive,
      },
      'folder.rescan': {
        run: () => void library.rescan(),
        enabled: () => library.path() !== null,
      },

      'view.grid': {
        run: () => {
          viewer.close();
          layout.focusGrid();
        },
        checked: () => !viewer.open(),
      },
      'view.loupe': {
        run: () => viewer.show(),
        enabled: () => photos.visible().length > 0,
        checked: viewer.open,
      },
      'editor.toggle': {
        run: () => {
          if (!viewer.open()) {
            if (!viewer.show()) return;
            this.editor.openEditor('edit');
            return;
          }
          this.editor.toggleEditor();
        },
        enabled: () => viewer.open() || photos.visible().length > 0,
        checked: () => viewer.open() && this.editor.active() && layout.inspector(),
      },
      'view.fullscreen': {
        run: () => fullscreen.toggle(),
        enabled: () => fullscreen.supported,
        checked: fullscreen.active,
      },
      'view.focusMode': { run: () => layout.toggleFocusMode(), checked: layout.focusMode },
      'view.sidebar': { run: () => layout.toggle('sidebar'), checked: layout.sidebar },
      'view.inspector': { run: () => layout.toggle('inspector'), checked: layout.inspector },
      'view.tileLarger': { run: () => this.resizeTiles(1) },
      'view.tileSmaller': { run: () => this.resizeTiles(-1) },
      'view.tileReset': {
        run: () => settings.set('grid.tileWidth', DEFAULTS['grid.tileWidth']),
      },
      'view.fit': {
        run: () =>
          settings.set('grid.fit', settings.get('grid.fit') === 'cover' ? 'contain' : 'cover'),
        checked: () => settings.get('grid.fit') === 'cover',
        enabled: () => !settings.get('grid.justified'),
      },
      'view.justified': this.toggle('grid.justified'),
      'view.names': this.toggle('grid.names'),
      'view.badges': this.toggle('grid.badges'),
      'grid.stackVariants': this.toggle('grid.stackVariants'),
      'view.folders': this.toggle('grid.folders'),

      'photos.filter': { run: () => layout.focusSearch() },
      'photos.sort.desc': this.toggle('library.sortDesc'),
      'photos.analyzeEyes': {
        run: () => void this.analyzeEyes(),
        enabled: () => photos.opened() !== null && photos.visible().length > 0,
        checked: () => this.quality.analyzing() || this.quality.hasReports(),
      },
      'photos.compareSelected': {
        run: () => this.toggleCompare(),
        enabled: () => this.compare.open() || photos.visible().length >= 2,
        checked: this.compare.open,
      },

      'photo.createVariant': {
        run: () => {
          const p = photos.currentPhoto();
          if (p && library.writable()) void photos.createVariant(p.sourceId);
        },
        enabled: canWritePhoto,
      },
      'photo.duplicateVariant': {
        run: () => {
          const p = photos.currentPhoto();
          if (p && library.writable()) void photos.createVariant(p.sourceId, p.id);
        },
        enabled: canWritePhoto,
      },
      'photo.renameVariant': {
        run: () => {
          if (canWriteVariant()) this.dialogs.show('renameVariant');
        },
        enabled: canWriteVariant,
      },
      'photo.deleteVariant': {
        run: () => {
          if (canWriteVariant()) this.dialogs.show('deleteVariant');
        },
        enabled: canWriteVariant,
      },
      'editor.copyOps': {
        run: () => void this.copyEdits(),
        enabled: () => photos.currentPhoto() !== null && photos.opened() !== null,
      },
      'editor.pasteOps': {
        run: () => {
          if (library.writable() && this.clipboard.hasOps()) this.dialogs.show('batchDevelop');
        },
        enabled: () =>
          library.writable() &&
          this.clipboard.hasOps() &&
          photos.opened() !== null &&
          targetIds().length > 0,
      },
      'editor.savePreset': {
        run: () => {
          if (!canWritePhoto()) return;
          this.clipboard.presetsMode.set('save');
          this.dialogs.show('presets');
        },
        enabled: canWritePhoto,
      },
      'editor.applyPreset': {
        run: () => {
          if (!canWritePhoto()) return;
          this.clipboard.presetsMode.set('apply');
          this.dialogs.show('presets');
        },
        enabled: canWritePhoto,
      },
      'editor.setSeriesReference': {
        run: () => this.editor.setSeriesReferenceFromCurrent(),
        enabled: () => photos.currentPhoto() !== null && photos.opened() !== null,
      },
      'editor.matchSeriesLook': {
        run: () => void this.editor.matchSeriesLookOnSelection(),
        enabled: () =>
          library.writable() &&
          photos.opened() !== null &&
          this.editor.seriesReference() !== null &&
          targetIds().length > 0,
      },
      'photo.export': {
        run: () => {
          if (photos.opened() === null || targetIds().length === 0) return;
          void this.editor.flushSave().then(() => this.dialogs.show('export'));
        },
        enabled: () => photos.opened() !== null && targetIds().length > 0,
      },
      'photo.copyPath': this.onPhoto((scanId, id) => this.copyPath(scanId, id)),

      'app.palette': this.dialog('palette'),
      'app.shortcuts': this.dialog('shortcuts'),
      'app.settings': this.dialog('settings'),
      'app.exportSettings': { run: () => void this.transfer.export() },
      'app.importSettings': this.dialog('importSettings'),
      'app.about': this.dialog('about'),
      'app.escape': { run: () => this.escape(), enabled: () => this.nextStep() !== null },
    });
    for (const by of SORTS) {
      this.actions.register(`photos.sort.${by}`, {
        run: () => settings.set('library.sort', by),
        checked: () => settings.get('library.sort') === by,
      });
    }
    for (const format of FORMATS) {
      this.actions.register(`photos.format.${format}`, {
        run: () => photos.format.set(format),
        checked: () => photos.format() === format,
      });
    }
    const targetIds = (): string[] => {
      if (this.compare.open()) {
        const active = this.compare.activePhotoId();
        return active ? [active] : [];
      }
      const photo = photos.currentPhoto();
      if (viewer.open()) return photo ? [photo.id] : [];
      return selection.effectiveTargetIds(photo?.id ?? null);
    };
    const canTag = () => library.writable() && photos.opened() !== null && targetIds().length > 0;
    const tagAction = (
      apply: (ids: string[]) => void,
      options: { advance?: boolean; checked?: () => boolean } = {},
    ): ActionHandler => ({
      run: () => {
        if (!library.writable() || !photos.opened()) return;
        const ids = targetIds();
        if (ids.length === 0) return;
        const beforeId = photos.currentPhoto()?.id ?? null;
        apply(ids);
        if (ids.length === 1 && (options.advance || settings.get('tagging.autoAdvance'))) {
          if (beforeId !== null && photos.cursor() === beforeId) photos.step(1);
        }
      },
      enabled: canTag,
      ...(options.checked ? { checked: options.checked } : {}),
    });
    for (const rating of RATINGS) {
      const checked = () => {
        const photo = photos.currentPhoto();
        return photo !== null && photos.tagsOf(photo.id).rating === rating;
      };
      const applyRating = (ids: string[]) => {
        void photos.setRating(ids, rating);
        if (ids.length >= 2) this.notices.show(SIDECAR_TEXTS.batchRated(ids.length, rating));
      };
      this.actions.register(`tag.rating.${rating}`, tagAction(applyRating, { checked }));
      this.actions.register(
        `tag.rating.${rating}.advance`,
        tagAction(applyRating, { advance: true }),
      );
    }
    for (const color of COLOR_LABELS) {
      const checked = () => {
        const photo = photos.currentPhoto();
        return photo !== null && photos.tagsOf(photo.id).color === color;
      };
      const applyColor = (ids: string[]) => {
        const allHave = ids.every((id) => photos.tagsOf(id).color === color);
        void photos.toggleColor(ids, color);
        if (ids.length >= 2) {
          this.notices.show(
            allHave
              ? SIDECAR_TEXTS.batchColorCleared(ids.length)
              : SIDECAR_TEXTS.batchColor(ids.length, SIDECAR_TEXTS.colors[color]),
          );
        }
      };
      this.actions.register(`tag.color.${color}`, tagAction(applyColor, { checked }));
      this.actions.register(`tag.color.${color}.advance`, tagAction(applyColor, { advance: true }));
    }
    const applyRejected = (ids: string[]) => {
      const allRejected = ids.every((id) => photos.tagsOf(id).rejected);
      void photos.toggleRejected(ids);
      if (ids.length >= 2) {
        this.notices.show(
          allRejected
            ? SIDECAR_TEXTS.batchUnrejected(ids.length)
            : SIDECAR_TEXTS.batchRejected(ids.length),
        );
      }
    };
    this.actions.register(
      'tag.rejected',
      tagAction(applyRejected, {
        checked: () => {
          const photo = photos.currentPhoto();
          return photo !== null && photos.tagsOf(photo.id).rejected;
        },
      }),
    );
    this.actions.register('tag.rejected.advance', tagAction(applyRejected, { advance: true }));
    if (this.actions.host === 'web') {
      this.actions.register(
        'photo.download',
        this.onPhoto((scanId) =>
          startDownload(this.doc, this.images.downloadUrl(scanId, photos.currentPhoto()!)),
        ),
      );
      return;
    }
    this.actions.registerAll({
      'photo.reveal': this.onPhoto((scanId, id) => this.photosApi.reveal(scanId, id)),
      'photo.openExternal': this.onPhoto((scanId, id) => this.photosApi.openExternal(scanId, id)),
      'app.quit': { run: () => void this.menu.quit().catch(() => undefined) },
    });
  }

  private toggle(key: BoolSetting): ActionHandler {
    return {
      run: () => this.settings.set(key, !this.settings.get(key)),
      checked: () => this.settings.get(key),
    };
  }

  private dialog(kind: DialogKind): ActionHandler {
    return { run: () => this.dialogs.show(kind) };
  }

  /** Something done with the photo that has the cursor; a failure is shown. */
  private onPhoto(run: (scanId: string, photoId: string) => unknown): ActionHandler {
    return {
      run: () => {
        const scanId = this.photos.opened()?.scanId;
        const photo = this.photos.currentPhoto();
        if (!scanId || !photo) return;
        void (async () => run(scanId, photo.id))().catch((e) =>
          this.notices.show(describeFsError(toFsError(e)), 'error'),
        );
      },
      enabled: () => this.photos.currentPhoto() !== null && this.photos.opened() !== null,
    };
  }

  private async pickFolder(): Promise<void> {
    if (!(await this.library.pick())) this.dialogs.show('folderPicker');
  }

  private async copyPath(scanId: string, photoId: string): Promise<void> {
    const { location } = await this.photosApi.info(scanId, photoId);
    await copyAndTell(location, this.doc, this.notices);
  }

  private async copyEdits(): Promise<void> {
    const scanId = this.photos.opened()?.scanId;
    const photo = this.photos.currentPhoto();
    if (!scanId || !photo) return;
    try {
      const ops =
        this.editor.active() && this.editor.photoId() === photo.id
          ? this.editor.ops()
          : (await this.sidecarApi.getSidecar(scanId, photo.id)).ops;
      const count = this.clipboard.copyFromOps(photo.name, ops);
      this.notices.show(count > 0 ? EDITOR_TEXTS.copiedOps(count) : EDITOR_TEXTS.noOpsToCopy);
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    }
  }

  private async analyzeEyes(): Promise<void> {
    if (this.quality.analyzing()) {
      this.quality.cancel();
      return;
    }
    const scanId = this.photos.opened()?.scanId;
    if (!scanId) return;
    const selected = this.selection.selectedIds();
    const visible = this.photos.visible();
    const ids =
      selected.size > 0
        ? visible.filter((p) => selected.has(p.id)).map((p) => p.id)
        : visible.map((p) => p.id);
    if (ids.length === 0) return;
    const analyzed = await this.quality.analyzeBatch(scanId, ids);
    if (analyzed > 0) this.notices.show(SHELL_TEXTS.eyesAnalyzed(analyzed));
  }

  private toggleCompare(): void {
    if (this.compare.open()) {
      this.compare.close();
      return;
    }
    const { ids, truncated } = this.compare.resolveCandidates();
    if (ids.length < 2) {
      this.notices.show(SHELL_TEXTS.compareNeedTwo);
      return;
    }
    this.compare.openWith(ids);
    if (truncated) this.notices.show(SHELL_TEXTS.compareCapped(MAX_COMPARE_PHOTOS));
  }

  private resizeTiles(direction: 1 | -1): void {
    const width = this.settings.get('grid.tileWidth');
    this.settings.set('grid.tileWidth', nextTileWidth(width, direction));
  }

  private nextStep() {
    return escStep({
      host: this.actions.host,
      viewer: this.viewer.open(),
      compare: this.compare.open(),
      lineHeal: this.editor.lineHealMode(),
      spotHeal: this.editor.spotHealMode(),
      maskTool: this.editor.maskTool() !== 'none',
      crop: this.editor.cropMode(),
      zoomed: this.viewer.zoomed(),
      fullscreen: this.fullscreen.active(),
      overlay: this.layout.overlay() !== null,
      focusMode: this.layout.focusMode(),
      hasSelection: this.selection.hasSelection(),
      filtered: this.photos.filtered(),
    });
  }

  private escape(): void {
    switch (this.nextStep()) {
      case 'lineHeal':
        return this.editor.exitLineHeal();
      case 'spotHeal':
        return this.editor.exitSpotHeal();
      case 'maskTool':
        return this.editor.exitMaskTool();
      case 'crop':
        return this.editor.cancelCrop();
      case 'compare':
        return this.compare.close();
      case 'overlay':
        this.layout.closeOverlay();
        return this.viewer.open() ? undefined : this.layout.focusGrid();
      case 'fullscreen':
        return this.fullscreen.exit();
      case 'fit':
        return this.viewer.fit();
      case 'viewer':
        return this.viewer.close();
      case 'focusMode':
        return this.layout.toggleFocusMode();
      case 'clearSelection':
        return this.selection.clear();
      case 'filter':
        return this.photos.clearFilter();
    }
  }
}
