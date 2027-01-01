import { DOCUMENT } from '@angular/common';
import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActionHandler, ActionService } from '../../core/actions/action.service';
import { SettingsStore } from '../../core/settings/settings.store';
import { COLOR_LABELS, ColorLabel, EMPTY_TAGS, Rating } from '../../core/sidecar/sidecar.models';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { DialogService } from '../../shared/dialog/dialog.service';
import { ActionButton } from '../../shared/action-button';
import { Icon } from '../../shared/icon';
import { NoticeService } from '../../shared/notices';
import { GRID_TEXTS } from '../grid/grid-texts';
import { EditorStore } from '../editor/editor.store';
import { LibraryStore } from '../library/library.store';
import { byKeyboard, ContextMenuService, pointOf } from '../menus/context-menu.service';
import { PhotosStore } from '../photos/photos.store';
import { PortraitQualityStore } from '../photos/portrait-quality.store';
import { LayoutStore } from '../shell/layout.store';
import { ActionIcon } from './action-icon';
import { Filmstrip } from './filmstrip';
import { ViewerImages } from './viewer-images';
import { ViewerStage } from './viewer-stage';
import { VIEWER_TEXTS } from './viewer-texts';
import { ViewerStore } from './viewer.store';

/** Toolbar and pointer go after this long without movement (ms). */
export const IDLE_MS = 2500;
/** Moving on quickly is not announced photo by photo (ms); as in the grid. */
const SAY_MS = 350;

/**
 * The large view (A31): the photo with the cursor of `PhotosStore` (A30) between a toolbar that
 * fades out and the filmstrip. Every function is an action (A33), the buttons run them by id.
 * Bar and slide show after comic-commander-tauri `features/reader/reader.ts`.
 */
@Component({
  selector: 'app-viewer',
  imports: [ActionButton, ActionIcon, Filmstrip, Icon, ViewerStage],
  templateUrl: './viewer.html',
  styleUrl: './viewer.css',
  providers: [ViewerImages],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    role: 'region',
    '[attr.aria-label]': 't.region(viewer.photo()?.name ?? "")',
    '[class.idle]': 'idle()',
    '[class.pinned]': 'pinned()',
    '[class.cropping]': 'editor.cropMode()',
    '(pointermove)': 'moved($event)',
    '(focusin)': 'wake()',
    '(focusout)': 'wake()',
  },
})
export class Viewer {
  protected readonly viewer = inject(ViewerStore);
  protected readonly editor = inject(EditorStore);
  protected readonly photos = inject(PhotosStore);
  private readonly quality = inject(PortraitQualityStore);
  protected readonly library = inject(LibraryStore);
  protected readonly layout = inject(LayoutStore);
  private readonly images = inject(ViewerImages);
  private readonly settings = inject(SettingsStore);
  private readonly dialogs = inject(DialogService);
  private readonly notices = inject(NoticeService);
  private readonly menus = inject(ContextMenuService);
  private readonly doc = inject(DOCUMENT);
  protected readonly t = VIEWER_TEXTS;
  protected readonly st = SIDECAR_TEXTS;
  protected readonly stars = [1, 2, 3, 4, 5] as const;
  protected readonly colorLabels = COLOR_LABELS;
  protected readonly writable = this.library.writable;
  protected readonly tags = computed(() => {
    const photo = this.viewer.photo();
    return photo ? this.photos.tagsOf(photo.id) : EMPTY_TAGS;
  });
  protected readonly hasAnyTag = computed(() => {
    const t = this.tags();
    return t.rating > 0 || t.color !== null || t.rejected;
  });

  private readonly stage = viewChild(ViewerStage);
  private readonly bar = viewChild<ElementRef<HTMLElement>>('bar');

  /** Nothing has moved for a while: no toolbar, no pointer. */
  protected readonly idle = signal(false);
  protected readonly pinned = computed(() => this.settings.values()['viewer.pinToolbar']);
  protected readonly filmstrip = computed(
    () => this.settings.values()['viewer.filmstrip'] && !this.layout.focusMode(),
  );
  private readonly count = computed(() => this.photos.visible().length);
  private readonly photoId = computed(() => this.viewer.photo()?.id);

  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private overBar = false;
  private pointerAt = '';
  private altPeeking = false;
  private eyeCycleIndex = -1;
  private eyeCyclePhotoId: string | null = null;
  private eyeRequestSeq = 0;

  constructor() {
    const destroyRef = inject(DestroyRef);
    inject(ActionService).registerAll(this.handlers(), destroyRef);
    const holdAbort = new AbortController();
    const holdOpts = { signal: holdAbort.signal };
    this.doc.addEventListener('keydown', (e) => this.onAltPeekKeyDown(e), holdOpts);
    this.doc.addEventListener('keyup', (e) => this.onAltPeekKeyUp(e), holdOpts);
    this.doc.addEventListener('wheel', () => this.stopAltPeek(), holdOpts);
    this.doc.addEventListener('visibilitychange', () => this.stopAltPeek(), holdOpts);
    this.doc.defaultView?.addEventListener('blur', () => this.stopAltPeek(), holdOpts);
    destroyRef.onDestroy(() => {
      holdAbort.abort();
      this.stopAltPeek();
      clearTimeout(this.idleTimer);
      this.viewer.playing.set(false);
    });
    this.wake();

    // slide show: the time starts when the photo is there; it waits for whoever looks closer
    effect((onCleanup) => {
      this.photoId();
      const seconds = Number(this.settings.values()['viewer.interval']);
      if (!this.viewer.playing() || !this.images.settled()) return;
      if (this.viewer.zoomed() || this.editor.active() || this.dialogs.open() !== null) return;
      // the menu is about the photo it was opened for
      if (this.menus.open() !== null) return;
      const timer = setTimeout(() => this.advance(), seconds * 1000);
      onCleanup(() => clearTimeout(timer));
    });
    // the same words as the grid, which follows the cursor, too: they are said once
    effect((onCleanup) => {
      this.photoId();
      const problem = this.images.problem();
      const timer = setTimeout(() => this.announce(problem ? this.t[problem] : ''), SAY_MS);
      onCleanup(() => clearTimeout(timer));
    });
    // a toolbar or filmstrip that goes takes the focus with it
    afterRenderEffect(() => {
      this.filmstrip();
      if (this.layout.focusMode()) this.overBar = false;
      if (this.doc.activeElement === this.doc.body) this.stage()?.focus();
    });
    // reset eye-zoom cycle when switching photos; follow face at 100 % when enabled (`E49`)
    effect(() => {
      const id = this.photoId();
      const pending = this.viewer.faceFollowPending();
      untracked(() => {
        if (id !== this.eyeCyclePhotoId) {
          this.eyeCycleIndex = -1;
          this.eyeCyclePhotoId = id ?? null;
        }
        if (pending && id) void this.followFaceForPhoto(id);
      });
    });
  }

  // ---- actions ----------------------------------------------------------------------------

  private handlers(): Record<string, ActionHandler> {
    const { viewer, editor, layout, photos, settings } = this;
    const forward = () => photos.photoIndex() < this.count() - 1;
    const back = () => photos.photoIndex() > 0;
    const next = { run: () => void photos.step(1), enabled: forward };
    const prev = { run: () => void photos.step(-1), enabled: back };
    const look = (x: number, y: number): ActionHandler => ({
      run: () => viewer.look(x, y),
      enabled: viewer.zoomed,
    });
    /** An arrow: pages at fit, moves the photo when it is zoomed in. */
    const arrow = (page: typeof next, pan: ActionHandler): ActionHandler => ({
      run: () => (viewer.zoomed() ? pan : page).run(),
      enabled: () => viewer.zoomed() || page.enabled(),
    });
    const [left, right, up, down] = [look(-1, 0), look(1, 0), look(0, -1), look(0, 1)];
    const slideshow = {
      run: () => this.toggleSlideshow(),
      enabled: () => this.count() > 1,
      checked: viewer.playing,
    };
    return {
      'viewer.left': arrow(prev, left),
      'viewer.right': arrow(next, right),
      'viewer.up': arrow(prev, up),
      'viewer.down': arrow(next, down),
      'viewer.next': next,
      'viewer.prev': prev,
      'viewer.first': { run: () => photos.jump(0), enabled: back },
      'viewer.last': { run: () => photos.jump(-1), enabled: forward },
      'viewer.panLeft': left,
      'viewer.panRight': right,
      'viewer.panUp': up,
      'viewer.panDown': down,
      'viewer.toggleActual': {
        run: () => viewer.toggleActual(),
        checked: viewer.actual,
      },
      'viewer.zoomNextEye': {
        run: () => void this.zoomNextEye(),
        checked: () => this.eyeCycleIndex >= 0 && viewer.zoomed(),
      },
      'viewer.toggleFaceFollow': {
        run: () => {
          viewer.toggleFaceFollow();
          this.notices.say(viewer.faceFollow() ? this.t.faceFollowOn : this.t.faceFollowOff);
        },
        checked: viewer.faceFollow,
      },
      'viewer.fit': {
        run: () => {
          this.eyeCycleIndex = -1;
          viewer.fit();
        },
        checked: () => !viewer.zoomed(),
      },
      'viewer.zoomIn': { run: () => viewer.step(1), enabled: viewer.zoomable },
      'viewer.zoomOut': { run: () => viewer.step(-1), enabled: viewer.zoomed },
      'viewer.rotateLeft': {
        run: () => (editor.active() && editor.writable() ? editor.rotate(270) : viewer.rotate(-1)),
      },
      'viewer.rotateRight': {
        run: () => (editor.active() && editor.writable() ? editor.rotate(90) : viewer.rotate(1)),
      },
      'viewer.toolbar': this.panel('viewer.pinToolbar'),
      'viewer.filmstrip': this.panel('viewer.filmstrip'),
      'viewer.space': {
        run: () => (settings.get('viewer.space') === 'next' ? next : slideshow).run(),
        enabled: () => (settings.get('viewer.space') === 'next' ? next : slideshow).enabled(),
      },
      'viewer.slideshow': slideshow,
      'viewer.menu': { run: () => this.menuAtCentre() },
      'viewer.close': { run: () => viewer.close() },
      'editor.toggle': {
        run: () => editor.toggleEditor(),
        checked: () => editor.active() && layout.inspector(),
      },
      'editor.portrait': {
        run: () => editor.openPortraitSection(),
        checked: () => editor.active() && editor.portraitSectionOpen(),
      },
      'editor.autoHeadshot': {
        run: () => editor.openHeadshotSection(),
        enabled: () => editor.writable(),
        checked: () => editor.active() && editor.portraitSectionOpen(),
      },
      'editor.colorGrading': {
        run: () => editor.openColorGradingSection(),
        checked: () => editor.active() && editor.colorGradingSectionOpen(),
      },
      'editor.crop': {
        run: () => (editor.cropMode() ? editor.cancelCrop() : editor.openCrop()),
        enabled: () => editor.writable(),
        checked: editor.cropMode,
      },
      'editor.spotHeal': {
        run: () => editor.toggleSpotHeal(),
        enabled: () => editor.writable(),
        checked: editor.spotHealMode,
      },
      'editor.spotPins': {
        run: () => editor.toggleSpotPins(),
        enabled: () => editor.hasSpots() || editor.spotHealMode(),
        checked: editor.spotPinsVisible,
      },
      'editor.lineHeal': {
        run: () => editor.toggleLineHeal(),
        enabled: () => editor.writable(),
        checked: editor.lineHealMode,
      },
      'editor.masks': {
        run: () => editor.openMasksSection(),
        checked: () => editor.active() && editor.maskSectionOpen(),
      },
      'editor.maskOverlay': {
        run: () => editor.toggleMaskOverlay(),
        enabled: () => editor.maskOps().length > 0,
        checked: editor.maskOverlayVisible,
      },
      'editor.maskOverlayStyle': {
        run: () => editor.cycleMaskOverlayStyle(),
        enabled: () => editor.maskOps().length > 0,
      },
      'editor.brushSmaller': {
        run: () =>
          editor.lineHealMode()
            ? editor.adjustLineWidth(-1)
            : editor.spotHealMode()
              ? editor.adjustSpotRadius(-1)
              : editor.adjustBrushRadius(-1),
        enabled: () =>
          editor.lineHealMode() ||
          editor.spotHealMode() ||
          editor.maskTool() === 'brushAdd' ||
          editor.maskTool() === 'brushSubtract',
      },
      'editor.brushLarger': {
        run: () =>
          editor.lineHealMode()
            ? editor.adjustLineWidth(1)
            : editor.spotHealMode()
              ? editor.adjustSpotRadius(1)
              : editor.adjustBrushRadius(1),
        enabled: () =>
          editor.lineHealMode() ||
          editor.spotHealMode() ||
          editor.maskTool() === 'brushAdd' ||
          editor.maskTool() === 'brushSubtract',
      },
      'editor.compare': {
        run: () => editor.toggleCompare(),
        checked: () => editor.compareMode() === 'original',
      },
      'editor.compareSplit': {
        run: () => editor.toggleSplitCompare(),
        checked: () => editor.compareMode() === 'split',
      },
      'editor.undo': {
        run: () => editor.undo(),
        enabled: editor.canUndo,
      },
      'editor.redo': {
        run: () => editor.redo(),
        enabled: editor.canRedo,
      },
      'editor.reset': {
        run: () => editor.resetAll(),
        enabled: () => editor.writable() && editor.hasAnyOps(),
      },
    };
  }

  /** What somebody asks for is shown, whatever the focus mode hid before. */
  private panel(key: 'viewer.pinToolbar' | 'viewer.filmstrip'): ActionHandler {
    const shown = () => this.settings.values()[key] && !this.layout.focusMode();
    return {
      run: () => {
        const show = !shown();
        this.layout.focusMode.set(false);
        this.settings.set(key, show);
        this.wake();
      },
      checked: shown,
    };
  }

  // ---- slide show -------------------------------------------------------------------------

  private toggleSlideshow(): void {
    const play = !this.viewer.playing();
    // started at the end it begins again
    if (play && this.photos.photoIndex() === this.count() - 1) this.photos.jump(0);
    this.viewer.playing.set(play);
    const seconds = Number(this.settings.get('viewer.interval'));
    this.notices.say(play ? this.t.slideshowOn(seconds) : this.t.slideshowOff);
    this.wake();
  }

  private advance(): void {
    if (this.photos.step(1)) return;
    this.viewer.playing.set(false);
    this.notices.show(this.t.slideshowEnd);
  }

  /** `Shift+z`: cycles through detected eyes sorted by sharpness at 100 %, then returns to Fit (`E49`). */
  private async zoomNextEye(): Promise<void> {
    const scanId = this.photos.opened()?.scanId;
    const photo = this.viewer.photo();
    if (!scanId || !photo) return;
    const seq = ++this.eyeRequestSeq;
    const report = await this.quality.ensurePhoto(scanId, photo.id);
    if (seq !== this.eyeRequestSeq || this.viewer.photo()?.id !== photo.id) return;

    const faces = report ? [...report.faces].sort((a, b) => b.sharpness - a.sharpness) : [];
    if (faces.length === 0) {
      this.eyeCycleIndex = -1;
      this.notices.show(this.t.noFaceDetected);
      this.viewer.toggleActual();
      return;
    }

    const nextIdx = this.viewer.zoomed() ? this.eyeCycleIndex + 1 : 0;
    if (nextIdx >= faces.length) {
      this.eyeCycleIndex = -1;
      this.viewer.fit();
      return;
    }
    this.eyeCyclePhotoId = photo.id;
    this.eyeCycleIndex = nextIdx;
    const eye = faces[nextIdx].bestEye;
    this.viewer.focusNormalizedAtActual(eye[0], eye[1]);
    this.notices.say(this.t.eyeFocus(nextIdx + 1, faces.length));
  }

  /** `Shift+f`: centers newly paged photo on its detected primary eye (or center fallback) at 100 % (`E49`). */
  private async followFaceForPhoto(photoId: string): Promise<void> {
    const scanId = this.photos.opened()?.scanId;
    if (!scanId) {
      this.viewer.focusNormalizedAtActual(0.5, 0.5);
      return;
    }
    const seq = ++this.eyeRequestSeq;
    const report = await this.quality.ensurePhoto(scanId, photoId);
    if (seq !== this.eyeRequestSeq || this.viewer.photo()?.id !== photoId) return;
    if (!this.viewer.faceFollowPending()) return;
    const target = report?.primaryEye ?? [0.5, 0.5];
    this.viewer.focusNormalizedAtActual(target[0], target[1]);
  }

  private announce(problem: string): void {
    untracked(() => {
      const photo = this.viewer.photo();
      if (!photo) return;
      const text = GRID_TEXTS.photo(photo.name, this.photos.photoIndex() + 1, this.count());
      this.notices.say(problem ? `${text}. ${problem}` : text);
    });
  }

  // ---- Option / Alt press-and-hold before/after peek ---------------------------------------

  private onAltPeekKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Alt') {
      if (e.repeat || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (!this.canAltPeek(e.target instanceof Element ? e.target : null)) return;
      this.altPeeking = true;
      this.editor.setPeekOriginal(true);
      return;
    }
    // Any other key pressed while Alt is held (e.g. Option+7 `|`, Alt+ArrowLeft) cancels peek.
    if (this.altPeeking) this.stopAltPeek();
  }

  private onAltPeekKeyUp(e: KeyboardEvent): void {
    if (!this.altPeeking) return;
    if (e.key === 'Alt' || !e.altKey) {
      e.preventDefault();
      this.stopAltPeek();
    }
  }

  private stopAltPeek(): void {
    if (!this.altPeeking) return;
    this.altPeeking = false;
    this.editor.setPeekOriginal(false);
  }

  private canAltPeek(target: Element | null): boolean {
    if (!this.viewer.open() || !this.editor.active() || this.editor.cropMode()) return false;
    // Mask brush uses Alt to invert add/subtract; spot & line heal use Alt+Scroll for size.
    if (
      this.editor.maskTool() !== 'none' ||
      this.editor.spotHealMode() ||
      this.editor.lineHealMode()
    ) {
      return false;
    }
    if (this.dialogs.open() !== null || this.menus.open() !== null) return false;
    if (target?.closest('[role="menu"],[role="menubar"],[role="listbox"]')) return false;
    if (
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable)
    ) {
      return false;
    }
    if (
      target instanceof HTMLInputElement &&
      !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'file', 'color'].includes(
        target.type,
      )
    ) {
      return false;
    }
    return true;
  }

  protected rate(n: Exclude<Rating, 0>): void {
    const photo = this.viewer.photo();
    if (!photo || !this.writable()) return;
    void this.photos.setRating([photo.id], this.tags().rating === n ? 0 : n);
  }

  protected toggleColor(color: ColorLabel): void {
    const photo = this.viewer.photo();
    if (!photo || !this.writable()) return;
    void this.photos.toggleColor([photo.id], color);
  }

  protected toggleRejected(): void {
    const photo = this.viewer.photo();
    if (!photo || !this.writable()) return;
    void this.photos.toggleRejected([photo.id]);
  }

  // ---- context menu -----------------------------------------------------------------------

  protected onContextMenu(e: MouseEvent): void {
    if (byKeyboard(e)) return this.menuAtCentre();
    this.stage()?.release();
    this.stage()?.focus();
    this.menus.viewer(pointOf(e));
  }

  private menuAtCentre(): void {
    const stage = this.stage();
    if (stage) this.menus.viewer(stage.centre(), true);
  }

  // ---- toolbar and pointer ----------------------------------------------------------------

  /** Shows both; they go again after a rest. */
  protected wake(): void {
    this.idle.set(false);
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      const bar = this.bar()?.nativeElement;
      if (!this.overBar && !bar?.contains(this.doc.activeElement)) this.idle.set(true);
    }, IDLE_MS);
  }

  protected moved(e: PointerEvent): void {
    // a browser tells of a move, too, when something changes below a resting pointer
    const at = `${e.clientX} ${e.clientY}`;
    if (at === this.pointerAt) return;
    this.pointerAt = at;
    // not while the photo is dragged; a finger taps
    if (e.buttons === 0 && e.pointerType !== 'touch') this.wake();
  }

  protected hover(e: PointerEvent, over: boolean): void {
    // the "hover" of a finger does not end
    if (e.pointerType !== 'touch') this.overBar = over;
    this.wake();
  }

  /** A finger has no other way to the toolbar: a tap brings it, even in the focus mode. */
  protected tapped(): void {
    if (this.layout.focusMode()) this.layout.toggleFocusMode();
    else if (!this.idle()) {
      clearTimeout(this.idleTimer);
      this.idle.set(true);
      return;
    }
    this.wake();
  }
}
