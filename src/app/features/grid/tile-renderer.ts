import { AreaIdent, AreaModelIf, CellRendererIf, RendererCleanupFnType } from '@guiexpert/table';
import { FolderNode } from '../../core/library/library.models';
import { PhotoEntry } from '../../core/photos/photos.models';
import { EMPTY_TAGS, PhotoQualityReport, PhotoTags } from '../../core/sidecar/sidecar.models';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { iconElement } from '../../shared/icon';
import { GridItem, isPhoto, keyOfItem } from '../photos/photos.store';
import { GRID_TEXTS } from './grid-texts';
import { StackInfo } from './variant-stack';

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
  /** Human-readable label of a variant (read from live state to preserve `PhotoEntry` identity). */
  variantLabel?(photo: PhotoEntry): string | undefined;
  /** Stack metadata when `grid.stackVariants` is active on a lead tile. */
  stack?(photo: PhotoEntry): StackInfo | undefined;
  /** Optional portrait eye-quality report for culling badges (`A79`, `E47`). */
  quality?(photo: PhotoEntry): PhotoQualityReport | undefined;
  /** Whether this photo currently holds the highest open-eye sharpness score in the folder. */
  isSharpest?(photo: PhotoEntry): boolean;
  /** Whether the tile is part of the current grid multi-selection (E26). */
  selected?(photo: PhotoEntry): boolean;
  /** Toggles expansion of a stacked photo group. */
  toggleStack?(sourceId: string): void;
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
  /** Updates only the tag & variant label overlay DOM in place without touching the image. */
  readonly refreshTags?: () => void;
  /** Updates only the selection ring & checkmark badge in place without touching the image. */
  readonly refreshSelection?: () => void;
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
  private readonly liveSelectionUpdaters = new Set<() => void>();
  private readonly liveStackUpdaters = new Set<() => void>();
  private readonly liveQualityUpdaters = new Set<() => void>();

  constructor(private readonly ctx: TileContext) {}

  /** Updates tag & variant label overlays on all mounted tiles without repainting or recreating `<img>`. */
  refreshTags(): void {
    for (const update of this.liveTagUpdaters) update();
  }

  /** Updates selection state & checkmark badges on all mounted tiles in place without repainting. */
  refreshSelection(): void {
    for (const update of this.liveSelectionUpdaters) update();
  }

  /** Updates stack badges on all mounted tiles in place without recreating `<img>`. */
  refreshStacks(): void {
    for (const update of this.liveStackUpdaters) update();
  }

  /** Updates portrait eye-quality badges on all mounted tiles in place without recreating `<img>`. */
  refreshQuality(): void {
    for (const update of this.liveQualityUpdaters) update();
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
    let image: Pick<DrawnTile, 'cleanup' | 'refresh' | 'refreshTags' | 'refreshSelection'> = {};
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
  ): Pick<DrawnTile, 'cleanup' | 'refresh' | 'refreshTags' | 'refreshSelection'> {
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
    let checkEl: HTMLElement | null = null;
    let cornerBrEl: HTMLElement | null = null;
    let variantEl: HTMLElement | null = null;
    let stackBtn: HTMLButtonElement | null = null;
    let qualityEl: HTMLElement | null = null;
    let renderedTagKey = '';
    let renderedSelected: boolean | null = null;
    let renderedStackKey = '';
    let renderedQualityKey = '';

    const ensureCornerBr = () => {
      if (!cornerBrEl) {
        cornerBrEl = doc.createElement('div');
        cornerBrEl.className = 'pc-corner-br';
        frame.append(cornerBrEl);
      }
      return cornerBrEl;
    };

    const tidyCornerBr = () => {
      if (cornerBrEl && cornerBrEl.childElementCount === 0) {
        cornerBrEl.remove();
        cornerBrEl = null;
      }
    };

    const refreshVariantBadge = () => {
      if (photo.variant === null) return;
      const label = this.ctx.variantLabel ? this.ctx.variantLabel(photo) : photo.variantLabel;
      const text = label || SIDECAR_TEXTS.variantShort(photo.variant);
      if (!variantEl) {
        variantEl = doc.createElement('span');
        variantEl.className = 'pc-variant';
        ensureCornerBr().prepend(variantEl);
      }
      variantEl.textContent = text;
      variantEl.title = label
        ? `${SIDECAR_TEXTS.variantBadge(photo.variant)} · ${label}`
        : SIDECAR_TEXTS.variantBadge(photo.variant);
    };

    const refreshStack = () => {
      const info = this.ctx.stack?.(photo);
      const key =
        info && info.extra > 0 ? `${info.total}:${info.extra}:${info.expanded ? 1 : 0}` : '';
      if (key === renderedStackKey) return;
      renderedStackKey = key;
      if (info && info.extra > 0) {
        if (!stackBtn) {
          stackBtn = doc.createElement('button');
          stackBtn.type = 'button';
          stackBtn.className = 'pc-stack';
          stackBtn.tabIndex = -1;
          stackBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this.ctx.toggleStack?.(photo.sourceId);
          });
          stackBtn.addEventListener('dblclick', (e) => e.stopPropagation());
          ensureCornerBr().append(stackBtn);
        }
        const label = info.expanded
          ? GRID_TEXTS.collapseStack(info.total)
          : GRID_TEXTS.expandStack(info.total);
        stackBtn.textContent = info.expanded ? `1/${info.total}` : `+${info.extra}`;
        stackBtn.setAttribute('aria-expanded', info.expanded ? 'true' : 'false');
        stackBtn.setAttribute('aria-label', label);
        stackBtn.title = label;
      } else {
        stackBtn?.remove();
        stackBtn = null;
        tidyCornerBr();
      }
    };

    const refreshSelection = () => {
      const selected = this.ctx.selected ? this.ctx.selected(photo) : false;
      if (selected === renderedSelected) return;
      renderedSelected = selected;
      tile.classList.toggle('is-selected', selected);
      tile.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        if (!checkEl) {
          checkEl = doc.createElement('span');
          checkEl.className = 'pc-check';
          checkEl.setAttribute('aria-hidden', 'true');
          checkEl.textContent = '✓';
          frame.append(checkEl);
        }
      } else {
        checkEl?.remove();
        checkEl = null;
      }
    };

    const refreshTags = () => {
      refreshVariantBadge();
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
    const refreshQuality = () => {
      const report = this.ctx.quality?.(photo);
      const sharpest = this.ctx.isSharpest ? this.ctx.isSharpest(photo) : false;
      const key =
        report && report.faceCount > 0
          ? `${report.anyClosed ? 2 : report.anySquinting ? 1 : 0}:${Math.round(report.bestSharpness)}:${sharpest ? 1 : 0}`
          : '';
      if (key === renderedQualityKey) return;
      renderedQualityKey = key;
      if (report && report.faceCount > 0) {
        if (!qualityEl) {
          qualityEl = doc.createElement('span');
          qualityEl.className = 'pc-eye-badge';
          frame.append(qualityEl);
        }
        qualityEl.classList.toggle('is-closed', report.anyClosed);
        qualityEl.classList.toggle('is-warn', !report.anyClosed && report.anySquinting);
        qualityEl.classList.toggle('is-sharpest', sharpest);
        const score = Math.round(report.bestSharpness);
        const mark = report.anyClosed ? '✕' : report.anySquinting ? '◐' : sharpest ? '★' : '●';
        qualityEl.textContent = `${mark} ${score}`;
        qualityEl.title = report.anyClosed
          ? GRID_TEXTS.eyeClosed(score)
          : report.anySquinting
            ? GRID_TEXTS.eyeSquinting(score)
            : GRID_TEXTS.eyeSharp(score);
      } else {
        qualityEl?.remove();
        qualityEl = null;
      }
    };
    refreshTags();
    refreshStack();
    refreshSelection();
    refreshQuality();
    this.liveTagUpdaters.add(refreshTags);
    this.liveSelectionUpdaters.add(refreshSelection);
    this.liveStackUpdaters.add(refreshStack);
    this.liveQualityUpdaters.add(refreshQuality);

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
      this.liveSelectionUpdaters.delete(refreshSelection);
      this.liveStackUpdaters.delete(refreshStack);
      this.liveQualityUpdaters.delete(refreshQuality);
      if (!img) return;
      img.onload = img.onerror = null;
      // scrolled past: the browser gives a request up that nobody waits for
      if (!img.complete) img.removeAttribute('src');
    };
    const refresh = () => {
      refreshTags();
      refreshStack();
      refreshSelection();
      refreshQuality();
      const src = this.ctx.src(photo);
      if (!src || src === shown) return;
      if (img) img.src = shown = src;
      else load();
    };
    return { cleanup, refresh, refreshTags, refreshSelection };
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
