import { DOCUMENT } from '@angular/common';
import { inject, Injectable, signal } from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { cancelled, describeFsError, toFsError } from '../../core/errors/fs-error';
import { FolderRef } from '../../core/library/library.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { actionItem, PopupAction, PopupItem } from '../../shared/menu-list';
import { NoticeService } from '../../shared/notices';
import { FolderCache } from '../library/folder-cache';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { copyAndTell } from '../shell/copy-path';
import { LayoutStore } from '../shell/layout.store';
import { MENUS_TEXTS } from './menus-texts';

/** What the menu opens at: a point, or the left end of a row that stays visible. */
export interface MenuAnchor {
  readonly x: number;
  readonly top: number;
  readonly bottom: number;
}

/** Where a folder was asked for its menu: each place offers what has an effect there. */
export type FolderPlace =
  | 'tree'
  /** Its tile in the folder above it. */
  | 'tile'
  /** Beside the tiles: the folder that is shown. */
  | 'shown';

export interface OpenMenu {
  /** Name of the photo or folder. */
  readonly label: string;
  readonly anchor: MenuAnchor;
  /** Read again and again: check marks and what is possible follow the app. */
  readonly items: () => readonly PopupItem[];
  /** Opened with a key: the first entry is marked. */
  readonly keyboard: boolean;
  /** Where the focus goes back to. */
  readonly before: HTMLElement | null;
}

export function pointOf(e: MouseEvent): MenuAnchor {
  return { x: e.clientX, top: e.clientY, bottom: e.clientY };
}

/** Below an element, or in its middle when it is as big as the photo of the large view. */
export function anchorAt(el: Element, middle = false): MenuAnchor {
  const { left, top, bottom, width, height } = el.getBoundingClientRect();
  if (!middle) return { x: left, top, bottom };
  return { x: left + width / 2, top: top + height / 2, bottom: top + height / 2 };
}

/**
 * Windows and Linux send `contextmenu` for the menu key and Shift+F10, too – to the element with
 * the focus, not to the tile with the cursor. A Mac sends it for Ctrl and a click, with button 0.
 */
export function byKeyboard(e: MouseEvent): boolean {
  return e.button === 0 && !e.ctrlKey && !(e as Partial<PointerEvent>).pointerType;
}

/**
 * The context menu (A45): which one is open and what is in it. The menus of a photo act on the
 * photo with the cursor – whoever opens one moves the cursor there first, as a click does.
 */
@Injectable({ providedIn: 'root' })
export class ContextMenuService {
  private readonly actions = inject(ActionService);
  private readonly library = inject(LibraryStore);
  private readonly photos = inject(PhotosStore);
  private readonly settings = inject(SettingsStore);
  private readonly folders = inject(FolderCache);
  private readonly layout = inject(LayoutStore);
  private readonly notices = inject(NoticeService);
  private readonly doc = inject(DOCUMENT);

  private readonly shown = signal<OpenMenu | null>(null);
  readonly open = this.shown.asReadonly();

  /** The photo with the cursor, in the grid. */
  photo(anchor: MenuAnchor, keyboard = false): void {
    this.show(this.photos.currentPhoto()?.name ?? '', anchor, keyboard, () => [
      {
        key: 'show',
        label: MENUS_TEXTS.show,
        shortcut: this.actions.shortcut('grid.open'),
        disabled: !this.actions.enabled('view.loupe'),
        run: () => this.actions.run('view.loupe'),
      },
      ...this.stackItem(),
      ...this.some('view.inspector'),
      ...this.tagging(),
      ...this.variants(),
      ...this.develop(),
      null,
      ...this.file(),
      ...this.wayBack(),
    ]);
  }

  /** The photo in the large view. */
  viewer(anchor: MenuAnchor, keyboard = false): void {
    this.show(this.photos.currentPhoto()?.name ?? '', anchor, keyboard, () => [
      ...this.some('viewer.toggleActual', 'viewer.zoomIn', 'viewer.zoomOut'),
      null,
      ...this.some('viewer.rotateLeft', 'viewer.rotateRight'),
      null,
      ...this.some('viewer.slideshow', 'view.inspector'),
      ...this.tagging(),
      ...this.variants(),
      ...this.develop(),
      null,
      ...this.file(),
      null,
      ...this.some('viewer.close'),
      ...this.wayBack(),
    ]);
  }

  folder(folder: FolderRef, anchor: MenuAnchor, place: FolderPlace, keyboard = false): void {
    const { path } = folder;
    const item = (key: string, label: string, run: () => void): PopupAction => ({
      key,
      label,
      run,
    });
    this.show(folder.name, anchor, keyboard, () => [
      ...(place === 'shown'
        ? []
        : [item('show', MENUS_TEXTS.showPhotos, () => this.look(() => this.library.open(path)))]),
      {
        ...item('recursive', MENUS_TEXTS.withSubfolders, () =>
          this.look(() => this.library.toggleRecursive(path)),
        ),
        checked: this.library.recursive(),
      },
      null,
      ...(place === 'tile'
        ? []
        : [item('rescan', MENUS_TEXTS.readAgain, () => this.readAgain(path))]),
      item('copy', this.actions.def('photo.copyPath')!.label, () => void this.copyPath(path)),
      ...this.wayBack(),
    ]);
  }

  /** The focus goes back to where it was. */
  close(): void {
    const before = this.shown()?.before;
    this.shown.set(null);
    if (before?.isConnected) before.focus({ preventScroll: true });
  }

  private show(
    label: string,
    anchor: MenuAnchor,
    keyboard: boolean,
    items: OpenMenu['items'],
  ): void {
    const active = this.doc.activeElement;
    const focused = active instanceof HTMLElement && active !== this.doc.body ? active : null;
    // one menu after the other: the entry of the old one that has the focus is about to go
    const before = this.shown() ? this.shown()!.before : focused;
    this.shown.set({ label, anchor, keyboard, items, before });
  }

  /** Those that exist in this app. */
  private some(...ids: string[]): PopupAction[] {
    return ids.filter((id) => this.actions.available(id)).map((id) => actionItem(this.actions, id));
  }

  private someRadio(...ids: string[]): PopupAction[] {
    return ids
      .filter((id) => this.actions.available(id))
      .map((id) => actionItem(this.actions, id, true));
  }

  /** Rating, colour label and rejected items; omitted in read-only mode (A47). */
  private tagging(): PopupItem[] {
    if (!this.library.writable()) return [];
    const ratings = this.someRadio(
      'tag.rating.0',
      'tag.rating.1',
      'tag.rating.2',
      'tag.rating.3',
      'tag.rating.4',
      'tag.rating.5',
    );
    const colors = this.some(
      'tag.color.red',
      'tag.color.yellow',
      'tag.color.green',
      'tag.color.blue',
    );
    const rejected = this.some('tag.rejected');
    if (ratings.length + colors.length + rejected.length === 0) return [];
    return [null, ...ratings, null, ...colors, null, ...rejected];
  }

  /** Variant lifecycle actions; omitted in read-only mode (A47, E24). */
  private variants(): PopupItem[] {
    if (!this.library.writable()) return [];
    const photo = this.photos.currentPhoto();
    const ids = ['photo.createVariant', 'photo.duplicateVariant'];
    if (photo && photo.variant !== null) {
      ids.push('photo.renameVariant', 'photo.deleteVariant');
    }
    const items = this.some(...ids);
    return items.length ? [null, ...items] : [];
  }

  /** Copy/paste edits and presets; omitted in read-only mode (E32). */
  private develop(): PopupItem[] {
    if (!this.library.writable()) return [];
    const items = this.some(
      'editor.copyOps',
      'editor.pasteOps',
      'editor.applyPreset',
      'editor.savePreset',
    );
    return items.length ? [null, ...items] : [];
  }

  /** Expand/collapse stack action when `grid.stackVariants` is active on a stacked group (E25). */
  private stackItem(): PopupItem[] {
    if (!this.settings.get('grid.stackVariants')) return [];
    const photo = this.photos.currentPhoto();
    if (!photo) return [];
    const info = this.photos.stackForSource(photo.sourceId);
    if (!info) return [];
    return [
      {
        key: 'toggleStack',
        label: info.expanded ? SIDECAR_TEXTS.collapseStack : SIDECAR_TEXTS.expandStack,
        run: () => this.photos.toggleStack(photo.sourceId),
      },
    ];
  }

  private file(): PopupAction[] {
    return this.some(
      'photo.export',
      'photo.download',
      'photo.openExternal',
      'photo.reveal',
      'photo.copyPath',
    );
  }

  /** Without a keyboard nothing else brings the panels back. */
  private wayBack(): PopupItem[] {
    return this.layout.focusMode() ? [null, ...this.some('view.focusMode')] : [];
  }

  /** In a narrow window the sidebar lies over the photos somebody wants to see. */
  private look(open: () => Promise<void>): void {
    void open();
    if (this.layout.overlay() === null) return;
    this.layout.closeOverlay();
    this.layout.focusGrid();
  }

  private readAgain(path: string): void {
    void this.folders.load(path, true);
    if (path === this.library.path()) void this.library.rescan();
  }

  private async copyPath(path: string): Promise<void> {
    const listing = await this.folders.load(path);
    if (listing) await copyAndTell(listing.location, this.doc, this.notices);
    else {
      const error = this.folders.error(path) ?? toFsError(cancelled());
      this.notices.show(describeFsError(error), 'error');
    }
  }
}
