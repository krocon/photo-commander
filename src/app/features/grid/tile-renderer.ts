import { AreaIdent, AreaModelIf, CellRendererIf, RendererCleanupFnType } from '@guiexpert/table';
import { FolderNode } from '../../core/library/library.models';
import { PhotoEntry } from '../../core/photos/photos.models';
import { iconElement } from '../../shared/icon';
import { GridItem, isPhoto } from '../photos/photos.store';

/** What the renderer asks the grid. */
export interface TileContext {
  /** Address of the thumbnail, `null` = it failed for good. */
  src(photo: PhotoEntry): string | null;
  /** The image did not load; `again` draws it once more. */
  failed(photo: PhotoEntry, again: () => void): void;
  names(): boolean;
  badges(): boolean;
  /** Text below the name of a folder, `''` = the number of photos is not known. */
  count(folder: FolderNode): string;
}

/**
 * One tile of the grid – plain DOM, no Angular: it is made while scrolling. Names are foreign
 * data: only `textContent` and attributes, never `innerHTML`. The table calls it once when a row
 * comes into view and keeps the elements as long as it is visible.
 */
export class TileRenderer implements CellRendererIf {
  constructor(private readonly ctx: TileContext) {}

  render(
    cell: HTMLDivElement,
    _row: number,
    _column: number,
    _area: AreaIdent,
    _model: AreaModelIf,
    value: unknown,
  ): RendererCleanupFnType | undefined {
    const item = value as GridItem | undefined;
    if (!item) return undefined;
    const doc = cell.ownerDocument;
    const tile = doc.createElement('div');
    tile.className = 'pc-tile';
    const frame = doc.createElement('div');
    frame.className = 'pc-frame';
    tile.append(frame);
    let cleanup: RendererCleanupFnType | undefined;
    if (isPhoto(item)) {
      cleanup = this.photo(frame, item);
      tile.title = item.rel;
    } else {
      this.folder(tile, frame, item);
    }
    if (this.ctx.names() || !isPhoto(item)) {
      const name = doc.createElement('div');
      name.className = 'pc-name';
      name.textContent = item.name;
      tile.append(name);
    }
    cell.append(tile);
    return cleanup;
  }

  private photo(frame: HTMLElement, photo: PhotoEntry): RendererCleanupFnType {
    const doc = frame.ownerDocument;
    // the format stands on the tile until the image covers it, or for good when there is none
    const format = doc.createElement('span');
    format.className = 'pc-format';
    format.textContent = photo.ext;
    frame.append(format);
    if (this.ctx.badges() && photo.format !== 'jpeg') {
      const badge = doc.createElement('span');
      badge.className = 'pc-badge';
      badge.textContent = photo.ext;
      frame.append(badge);
    }
    let alive = true;
    let img: HTMLImageElement | null = null;
    const load = () => {
      const src = this.ctx.src(photo);
      if (!src || !alive) return;
      img = doc.createElement('img');
      img.alt = photo.name;
      img.decoding = 'async';
      img.draggable = false;
      img.onload = () => frame.classList.add('pc-loaded');
      img.onerror = () => {
        img?.remove();
        img = null;
        if (alive) this.ctx.failed(photo, load);
      };
      img.src = src;
      frame.prepend(img);
    };
    load();
    return () => {
      alive = false;
      if (!img) return;
      img.onload = img.onerror = null;
      // scrolled past: the browser gives a request up that nobody waits for
      if (!img.complete) img.removeAttribute('src');
    };
  }

  private folder(tile: HTMLElement, frame: HTMLElement, folder: FolderNode): void {
    const doc = tile.ownerDocument;
    tile.classList.add('pc-folder');
    tile.title = folder.name;
    frame.append(iconElement(doc, 'folder', 56));
    const count = this.ctx.count(folder);
    if (count) {
      const label = doc.createElement('span');
      label.className = 'pc-count';
      label.textContent = count;
      frame.append(label);
    }
  }
}
