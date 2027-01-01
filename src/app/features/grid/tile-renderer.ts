import { AreaIdent, AreaModelIf, CellRendererIf, RendererCleanupFnType } from '@guiexpert/table';
import { FolderNode } from '../../core/library/library.models';
import { PhotoEntry } from '../../core/photos/photos.models';
import { EMPTY_TAGS, PhotoTags } from '../../core/sidecar/sidecar.models';
import { iconElement } from '../../shared/icon';
import { GridItem, isPhoto, keyOfItem } from '../photos/photos.store';

/** What the renderer asks the grid. */
export interface TileContext {
  /** Address of the thumbnail, `null` = it failed for good. */
  src(photo: PhotoEntry): string | null;
  /** The image did not load; `again` draws it once more. */
  failed(photo: PhotoEntry, again: () => void): void;
  names(): boolean;
  badges(): boolean;
  tagBadges?(): boolean;
  tags?(photo: PhotoEntry): PhotoTags;
  /** Text below the name of a folder, `''` = the number of photos is not known. */
  count(folder: FolderNode): string;
  /** The thumbnail is there; its pixels tell the shape of the photo. */
  loaded?(photo: PhotoEntry, width: number, height: number): void;
}

export interface DrawnTile {
  readonly el: HTMLElement;
  /** The tile is gone for good. */
  readonly cleanup?: RendererCleanupFnType;
  /** Another size or scan: the image stays until the one from the new address is there. */
  readonly refresh?: () => void;
  /** Updates only the tag overlay DOM in place without touching the image. */
  readonly refreshTags?: () => void;
}

/** Which item a tile stands for; not in the DOM, because the key of a folder is its path. */
const ITEMS = new WeakMap<Element, GridItem>();

/** The item whose tile holds this element, `undefined` = beside the tiles. */
export function itemOfTile(target: EventTarget | null): GridItem | undefined {
  const tile = target instanceof Element ? target.closest('.pc-tile') : null;
  return tile ? ITEMS.get(tile) : undefined;
}

/** The tile of an item, `undefined` = it is not drawn at the moment. */
export function tileOfItem(grid: Element, key: string): Element | undefined {
  return [...grid.querySelectorAll('.pc-tile')].find((tile) => {
    const item = ITEMS.get(tile);
    return item !== undefined && keyOfItem(item) === key;
  });
}

/**
 * One tile of the grid – plain DOM, no Angular: it is made while scrolling. Names are foreign
 * data: only `textContent` and attributes, never `innerHTML`. The table calls it once when a row
 * comes into view and keeps the elements as long as it is visible.
 */
export class TileRenderer implements CellRendererIf {
  private readonly liveTagUpdaters = new Set<() => void>();

  constructor(private readonly ctx: TileContext) {}

  /** Updates tag overlays on all currently mounted tiles without repainting or recreating `<img>`. */
  refreshTags(): void {
    for (const update of this.liveTagUpdaters) update();
  }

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
    const { el, cleanup } = this.tile(cell.ownerDocument, item);
    cell.append(el);
    return cleanup;
  }

  /** The tile alone; the justified grid puts several into one cell (A44). */
  tile(doc: Document, item: GridItem): DrawnTile {
    const tile = doc.createElement('div');
    tile.className = 'pc-tile';
    ITEMS.set(tile, item);
    const frame = doc.createElement('div');
    frame.className = 'pc-frame';
    tile.append(frame);
    let image: Pick<DrawnTile, 'cleanup' | 'refresh' | 'refreshTags'> = {};
    if (isPhoto(item)) {
      image = this.photo(tile, frame, item);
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
    return { el: tile, ...image };
  }

  private photo(
    tile: HTMLElement,
    frame: HTMLElement,
    photo: PhotoEntry,
  ): Pick<DrawnTile, 'cleanup' | 'refresh' | 'refreshTags'> {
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

    let rejectedEl: HTMLElement | null = null;
    let tagBarEl: HTMLElement | null = null;
    let colorStripEl: HTMLElement | null = null;
    let renderedTagKey = '';

    const refreshTags = () => {
      const show = this.ctx.tagBadges ? this.ctx.tagBadges() : true;
      const tags = show && this.ctx.tags ? this.ctx.tags(photo) : EMPTY_TAGS;
      const key = `${show ? 1 : 0}:${tags.rating}:${tags.color ?? ''}:${tags.rejected ? 1 : 0}`;
      if (key === renderedTagKey) return;
      renderedTagKey = key;

      tile.classList.toggle('is-rejected', tags.rejected);

      if (tags.rejected) {
        if (!rejectedEl) {
          rejectedEl = doc.createElement('span');
          rejectedEl.className = 'pc-rejected';
          rejectedEl.setAttribute('aria-hidden', 'true');
          rejectedEl.textContent = '✕';
          frame.append(rejectedEl);
        }
      } else {
        rejectedEl?.remove();
        rejectedEl = null;
      }

      if (tags.color) {
        if (!colorStripEl) {
          colorStripEl = doc.createElement('span');
          colorStripEl.setAttribute('aria-hidden', 'true');
          frame.append(colorStripEl);
        }
        colorStripEl.className = `pc-color-strip pc-color-${tags.color}`;
      } else {
        colorStripEl?.remove();
        colorStripEl = null;
      }

      if (tags.rating > 0 || tags.color) {
        if (!tagBarEl) {
          tagBarEl = doc.createElement('span');
          tagBarEl.className = 'pc-tag-bar';
          tagBarEl.setAttribute('aria-hidden', 'true');
          frame.append(tagBarEl);
        }
        tagBarEl.replaceChildren();
        if (tags.color) {
          const dot = doc.createElement('span');
          dot.className = `pc-color-dot pc-color-${tags.color}`;
          tagBarEl.append(dot);
        }
        if (tags.rating > 0) {
          const stars = doc.createElement('span');
          stars.className = 'pc-stars';
          stars.textContent = '★'.repeat(tags.rating);
          tagBarEl.append(stars);
        }
      } else {
        tagBarEl?.remove();
        tagBarEl = null;
      }
    };
    refreshTags();
    this.liveTagUpdaters.add(refreshTags);

    let alive = true;
    let img: HTMLImageElement | null = null;
    let shown = '';
    const load = () => {
      const src = this.ctx.src(photo);
      if (!src || !alive) return;
      shown = src;
      const image = (img = doc.createElement('img'));
      img.alt = photo.name;
      img.decoding = 'async';
      img.draggable = false;
      img.onload = () => {
        frame.classList.add('pc-loaded');
        this.ctx.loaded?.(photo, image.naturalWidth, image.naturalHeight);
      };
      img.onerror = () => {
        img?.remove();
        img = null;
        frame.classList.remove('pc-loaded');
        if (alive) this.ctx.failed(photo, load);
      };
      img.src = src;
      frame.prepend(img);
    };
    load();
    const cleanup = () => {
      alive = false;
      this.liveTagUpdaters.delete(refreshTags);
      if (!img) return;
      img.onload = img.onerror = null;
      // scrolled past: the browser gives a request up that nobody waits for
      if (!img.complete) img.removeAttribute('src');
    };
    const refresh = () => {
      refreshTags();
      const src = this.ctx.src(photo);
      if (!src || src === shown) return;
      if (img) img.src = shown = src;
      else load();
    };
    return { cleanup, refresh, refreshTags };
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
