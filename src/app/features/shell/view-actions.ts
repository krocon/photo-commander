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
import { COLOR_LABELS, RATINGS } from '../../core/sidecar/sidecar.models';
import { DialogKind, DialogService } from '../../shared/dialog/dialog.service';
import { NoticeService } from '../../shared/notices';
import { nextTileWidth } from '../grid/tile-size';
import { LibraryStore } from '../library/library.store';
import { FormatFilter } from '../photos/photo-filter';
import { PhotosStore } from '../photos/photos.store';
import { SettingsTransfer } from '../settings/settings-transfer';
import { ViewerStore } from '../viewer/viewer.store';
import { copyAndTell } from './copy-path';
import { escStep } from './esc-step';
import { LayoutStore } from './layout.store';

type BoolSetting = {
  [K in keyof SettingsValues]: SettingsValues[K] extends boolean ? K : never;
}[keyof SettingsValues];

const SORTS = ['name', 'taken', 'modified', 'size', 'rating'] as const;
const FORMATS: readonly FormatFilter[] = ['all', 'jpeg', 'raw', 'other'];

/**
 * What the actions of the contexts `global` do (A33); the tree and the large view register their
 * own. Buttons, menus, keys and the palette all come through here. Registered once by the root
 * component.
 */
@Injectable({ providedIn: 'root' })
export class ViewActions {
  private readonly actions = inject(ActionService);
  private readonly settings = inject(SettingsStore);
  private readonly library = inject(LibraryStore);
  private readonly photos = inject(PhotosStore);
  private readonly viewer = inject(ViewerStore);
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
    const { library, photos, viewer, layout, settings, fullscreen } = this;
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
      'view.folders': this.toggle('grid.folders'),

      'photos.filter': { run: () => layout.focusSearch() },
      'photos.sort.desc': this.toggle('library.sortDesc'),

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
    const canTag = () =>
      library.writable() && photos.currentPhoto() !== null && photos.opened() !== null;
    const tagAction = (
      apply: (id: string) => void,
      options: { advance?: boolean; checked?: () => boolean } = {},
    ): ActionHandler => ({
      run: () => {
        const photo = photos.currentPhoto();
        if (!library.writable() || !photo || !photos.opened()) return;
        const beforeId = photo.id;
        apply(beforeId);
        if (options.advance || settings.get('tagging.autoAdvance')) {
          if (photos.cursor() === beforeId) photos.step(1);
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
      this.actions.register(
        `tag.rating.${rating}`,
        tagAction((id) => void photos.setRating([id], rating), { checked }),
      );
      this.actions.register(
        `tag.rating.${rating}.advance`,
        tagAction((id) => void photos.setRating([id], rating), { advance: true }),
      );
    }
    for (const color of COLOR_LABELS) {
      const checked = () => {
        const photo = photos.currentPhoto();
        return photo !== null && photos.tagsOf(photo.id).color === color;
      };
      this.actions.register(
        `tag.color.${color}`,
        tagAction((id) => void photos.toggleColor([id], color), { checked }),
      );
      this.actions.register(
        `tag.color.${color}.advance`,
        tagAction((id) => void photos.toggleColor([id], color), { advance: true }),
      );
    }
    this.actions.register(
      'tag.rejected',
      tagAction((id) => void photos.toggleRejected([id]), {
        checked: () => {
          const photo = photos.currentPhoto();
          return photo !== null && photos.tagsOf(photo.id).rejected;
        },
      }),
    );
    this.actions.register(
      'tag.rejected.advance',
      tagAction((id) => void photos.toggleRejected([id]), { advance: true }),
    );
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

  private resizeTiles(direction: 1 | -1): void {
    const width = this.settings.get('grid.tileWidth');
    this.settings.set('grid.tileWidth', nextTileWidth(width, direction));
  }

  private nextStep() {
    return escStep({
      host: this.actions.host,
      viewer: this.viewer.open(),
      zoomed: this.viewer.zoomed(),
      fullscreen: this.fullscreen.active(),
      overlay: this.layout.overlay() !== null,
      focusMode: this.layout.focusMode(),
      filtered: this.photos.filtered(),
    });
  }

  private escape(): void {
    switch (this.nextStep()) {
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
      case 'filter':
        return this.photos.clearFilter();
    }
  }
}
