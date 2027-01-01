import {
  computed,
  effect,
  inject,
  Injectable,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { PhotosStore } from '../photos/photos.store';
import {
  CENTRE,
  clampPan,
  clampZoom,
  fitZoom,
  place,
  Placement,
  Point,
  Rotation,
  shownSize,
  Size,
  turn,
  turnPan,
  zoomAround,
  zoomStep,
} from './zoom-math';

/** How large the photo is; not `exact` = only its shape is known, the size is made up. */
export interface PictureSize {
  readonly size: Size;
  readonly exact: boolean;
}

/** `zoom: null` = fit, whatever the size of the stage. */
interface View {
  readonly zoom: number | null;
  readonly pan: Point;
  /** Carry 100 % face-follow zoom into the newly paged photo once its eye target is known (`E49`). */
  readonly pendingFaceFollow: boolean;
}
const FIT: View = { zoom: null, pan: CENTRE, pendingFaceFollow: false };

/** One press of a key moves the photo by this part of the stage. */
const PAN_STEP = 0.1;

const sameSize = (a: Size, b: Size) => a.width === b.width && a.height === b.height;

/**
 * The large view (root store): a layer over the grid (A31). It shows the photo with the cursor,
 * so that closing it leaves the grid at the photo seen last. Zoom and place last until the next
 * photo, a rotation until the folder changes; nothing is saved.
 */
@Injectable({ providedIn: 'root' })
export class ViewerStore {
  private readonly photos = inject(PhotosStore);

  private readonly shown = signal(false);
  readonly photo = this.photos.currentPhoto;
  /** Open, and there is a photo to show (the last one may vanish while it is open). */
  readonly open = computed(() => this.shown() && this.photo() !== null);
  private readonly photoId = computed(() => this.photo()?.id ?? null);

  /** Measured by the view: the stage in CSS pixels, device pixels per CSS pixel, the photo. */
  readonly stage = signal<Size>({ width: 0, height: 0 }, { equal: sameSize });
  readonly dpr = signal(1);
  readonly picture = signal<PictureSize | null>(null, {
    equal: (a, b) => a === b || (!!a && !!b && a.exact === b.exact && sameSize(a.size, b.size)),
  });

  private readonly rotations = signal<ReadonlyMap<string, Rotation>>(new Map());
  readonly rotation = computed<Rotation>(() => this.rotations().get(this.photoId() ?? '') ?? 0);

  /** When enabled, paging while zoomed in automatically centers on the next photo's eye (`E49`). */
  readonly faceFollow = signal(false);

  /** Every photo starts at fit, unless `faceFollow` carries zoom across paging (`E49`). */
  private readonly view = linkedSignal<string | null, View>({
    source: this.photoId,
    computation: (nextId, prev) => {
      const keepFace =
        nextId !== null &&
        prev !== undefined &&
        prev.source !== null &&
        prev.source !== nextId &&
        (prev.value.zoom !== null || prev.value.pendingFaceFollow) &&
        untracked(this.faceFollow);
      return keepFace ? { zoom: null, pan: CENTRE, pendingFaceFollow: true } : FIT;
    },
  });
  /** True when the current photo awaits face-follow eye centering (`E49`). */
  readonly faceFollowPending = computed(() => this.view().pendingFaceFollow);
  /** 100 % was asked for before the size was known: done as soon as it is. */
  private readonly asked = linkedSignal<string | null, Point | null>({
    source: this.photoId,
    computation: () => null,
  });
  /** Normalized 100 % focus point queued before exact image dimensions arrive (`E49`). */
  private readonly askedNorm = linkedSignal<string | null, Point | null>({
    source: this.photoId,
    computation: () => null,
  });
  private readonly fitting = computed(() => {
    const picture = this.picture();
    return picture ? fitZoom(picture.size, this.rotation(), this.stage(), this.dpr()) : 1;
  });
  /** Device pixels per image pixel, 1 = 100 % (A32). */
  readonly zoom = computed(() => clampZoom(this.view().zoom ?? 0, this.fitting()));
  /** Larger than "fit": `Esc` goes back to it before anything else. */
  readonly zoomed = computed(() => this.zoom() > this.fitting() * 1.001);
  /** The size is known: only then a zoom means something. */
  readonly zoomable = computed(() => this.picture()?.exact === true);
  readonly percent = computed(() => (this.zoomable() ? Math.round(this.zoom() * 100) : null));
  readonly actual = computed(() => this.zoomable() && Math.abs(this.zoom() - 1) < 0.001);

  private readonly pan = computed(() => this.clamped(this.view().pan, this.zoom()));
  readonly placement = computed<Placement | null>(() => {
    const picture = this.picture();
    const stage = this.stage();
    if (!picture || stage.width <= 0 || stage.height <= 0) return null;
    return place(
      picture.size,
      this.rotation(),
      this.zoom(),
      this.fitting(),
      this.pan(),
      stage,
      this.dpr(),
    );
  });

  /** The slide show runs; the view turns the pages. */
  readonly playing = signal(false);

  constructor() {
    const folder = computed(() => this.photos.opened()?.folder.path ?? null);
    effect(() => {
      folder();
      untracked(() => this.rotations.set(new Map()));
    });
    effect(() => {
      const at = this.asked();
      if (!at || !this.zoomable()) return;
      untracked(() => {
        this.asked.set(null);
        this.zoomTo(1, at);
      });
    });
    effect(() => {
      const norm = this.askedNorm();
      if (!norm || !this.zoomable()) return;
      untracked(() => {
        this.askedNorm.set(null);
        this.focusNormalizedAtActual(norm.x, norm.y);
      });
    });
  }

  /** Opens at `id`, else at the current, the last or the first photo; `false` = there is none. */
  show(id?: string): boolean {
    const start = id ?? this.photos.startPhoto()?.id;
    if (start === undefined) return false;
    this.photos.setCursor(start);
    this.shown.set(true);
    return true;
  }

  close(): void {
    this.shown.set(false);
    this.playing.set(false);
    this.fit();
  }

  fit(): void {
    this.view.set(FIT);
    this.asked.set(null);
    this.askedNorm.set(null);
  }

  toggleFaceFollow(): void {
    this.faceFollow.update((v) => !v);
  }

  /** 100 % with what is at `at` staying there (from the middle of the stage), or back to fit. */
  toggleActual(at: Point = CENTRE): void {
    if (this.actual() || this.asked()) this.fit();
    else if (this.zoomable()) this.zoomTo(1, at);
    else this.asked.set(at);
  }

  /**
   * Centers the viewport at 100 % on normalized image coordinates `(normX, normY)` in `[0, 1]²`
   * without toggling back to Fit when already at 100 % (`E49` eye cycling & face follow).
   */
  focusNormalizedAtActual(normX: number, normY: number): void {
    const nx = Math.min(1, Math.max(0, normX));
    const ny = Math.min(1, Math.max(0, normY));
    const picture = this.picture();
    if (!picture || !this.zoomable()) {
      this.asked.set(null);
      this.askedNorm.set({ x: nx, y: ny });
      this.view.update((v) => (v.pendingFaceFollow ? { ...v, pendingFaceFollow: false } : v));
      return;
    }
    this.asked.set(null);
    this.askedNorm.set(null);
    const fit = this.fitting();
    const zoom = clampZoom(1, fit);
    if (zoom <= fit * 1.001) {
      this.fit();
      return;
    }
    const shown = shownSize(picture.size, this.rotation(), zoom, this.dpr());
    const dx = (0.5 - nx) * shown.width;
    const dy = (0.5 - ny) * shown.height;
    this.view.set({
      zoom,
      pan: this.clamped({ x: dx, y: dy }, zoom),
      pendingFaceFollow: false,
    });
  }

  /**
   * 1-click 100 % face zoom (`E45`): zooms to 100 % and centers the viewport on normalized image
   * coordinates `(normX, normY)` in `[0, 1]²`, or returns to Fit when already at 100 %.
   */
  toggleActualAtNormalized(normX: number, normY: number): void {
    if (this.actual() || this.asked()) {
      this.fit();
      return;
    }
    this.focusNormalizedAtActual(normX, normY);
  }

  step(direction: 1 | -1): void {
    this.zoomTo(zoomStep(this.zoom(), this.fitting(), direction), CENTRE);
  }

  zoomBy(factor: number, at: Point): void {
    this.zoomTo(this.zoom() * factor, at);
  }

  /** Moves the photo to `pan`, as far as it goes. */
  panTo(pan: Point): void {
    this.view.update((v) => ({ ...v, pan: this.clamped(pan, this.zoom()) }));
  }

  /** Where the photo is now, the start of a drag. */
  position(): Point {
    return this.pan();
  }

  /** Looks further to the right (`x: 1`), down (`y: 1`) …: the photo moves the other way. */
  look(x: number, y: number): void {
    const { width, height } = this.stage();
    const pan = this.pan();
    this.panTo({ x: pan.x - x * width * PAN_STEP, y: pan.y - y * height * PAN_STEP });
  }

  rotate(direction: 1 | -1): void {
    const id = this.photoId();
    if (id === null) return;
    const pan = turnPan(this.pan(), direction);
    this.rotations.update((all) => new Map(all).set(id, turn(all.get(id) ?? 0, direction)));
    this.panTo(pan);
  }

  private zoomTo(wanted: number, at: Point): void {
    if (!this.zoomable()) return;
    const fit = this.fitting();
    const zoom = clampZoom(wanted, fit);
    if (zoom <= fit * 1.001) return this.fit();
    const pan = zoomAround(this.pan(), at, zoom / this.zoom());
    this.view.set({ zoom, pan: this.clamped(pan, zoom), pendingFaceFollow: false });
  }

  private clamped(pan: Point, zoom: number): Point {
    const picture = this.picture();
    if (!picture) return CENTRE;
    return clampPan(pan, shownSize(picture.size, this.rotation(), zoom, this.dpr()), this.stage());
  }
}
