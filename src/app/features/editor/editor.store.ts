import { computed, DestroyRef, effect, inject, Injectable, signal, untracked } from '@angular/core';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import { SettingsStore } from '../../core/settings/settings.store';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import type {
  DetectedMaskRegion,
  EditOp,
  FaceContourFace,
  FaceContourSliderKey,
  HeadshotPreset,
  LineHealStroke,
  MaskShape,
  MaskTarget,
  OklabRange,
  PortraitStyle,
  SpotHealEntry,
  SpotHealMode,
} from '../../core/sidecar/sidecar.models';
import { NoticeService } from '../../shared/notices';
import type { Bins } from '../inspector/histogram-math';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewerStore } from '../viewer/viewer.store';
import {
  activeKnownOpCount,
  activeSliderParams,
  addOp,
  addRotateStep,
  appendLineStrokeToChain,
  appendMaskShape,
  appendSpotToChain,
  cloneOps,
  createMaskedOp,
  defaultParams,
  EditHistory,
  insertCanonicalRetouchOp,
  isNeutralParams,
  KnownOpType,
  mergePortraitOpsCanonical,
  moveOp,
  nextLineStrokeId,
  nextMaskShapeId,
  nextOpId,
  nextSpotId,
  opsEqual,
  readContourFaces,
  readLineStrokes,
  readMaskShapes,
  readSpots,
  removeLineStrokeFromOp,
  removeMaskShape,
  removeOp,
  removeSpotFromOp,
  resetAllKnown,
  setMaskShapesEnabledByPrefix,
  toggleFlipAxis,
  toggleMaskShape,
  toggleOp,
  updateLineStrokeInOp,
  updateMaskedOp,
  updateMaskShape,
  updateSpotInOp,
  upsertFromSlider,
  upsertMaskSubOp,
} from './action-chain.logic';
import {
  clamp,
  DEFAULT_AUTO_MASK_TOLERANCE,
  DEFAULT_LINE_HEAL_FEATHER,
  DEFAULT_LINE_HEAL_OPACITY,
  DEFAULT_SPOT_FEATHER,
  DEFAULT_SPOT_OPACITY,
  MaskOverlayOptions,
  MaskOverlayStyle,
} from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';

export type DockTab = 'info' | 'edit' | 'actions';
export type EditSubTab = 'basic' | 'portrait' | 'retouch' | 'masks';
export type CompareMode = 'off' | 'original' | 'split';
export type MaskToolMode =
  'none' | 'teethSeed' | 'eyesSeed' | 'brushAdd' | 'brushSubtract' | 'radial' | 'linear';

const MIN_BRUSH_RADIUS = 0.002;
const MAX_BRUSH_RADIUS = 0.15;
const MIN_AUTO_MASK_TOLERANCE = 0.04;
const MAX_AUTO_MASK_TOLERANCE = 0.35;
const MIN_SPOT_RADIUS = 0.002;
const MAX_SPOT_RADIUS = 0.15;
const MIN_LINE_WIDTH = 0.001;
const MAX_LINE_WIDTH = 0.06;
const OVERLAY_STYLES: readonly MaskOverlayStyle[] = ['red', 'cyan', 'alpha'];

export interface CropParams {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly angle: number;
  readonly aspect?: string;
}

const DEFAULT_CROP_PARAMS: CropParams = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  angle: 0,
  aspect: 'free',
};

export const SAVE_DEBOUNCE_MS = 300;

/**
 * Non-destructive photo editor state (`A52`, `E28`–`E31`):
 * loads the current photo's full sidecar ops on entry, exposes immutable chain operations with
 * per-photo undo/redo + gesture coalescing, debounces writes to `SidecarApi.saveSidecar` and
 * flushes immediately on photo change or editor close.
 */
@Injectable({ providedIn: 'root' })
export class EditorStore {
  private readonly sidecar = inject(SidecarApi);
  private readonly settings = inject(SettingsStore);
  private readonly photos = inject(PhotosStore);
  private readonly selection = inject(SelectionStore);
  private readonly library = inject(LibraryStore);
  private readonly viewer = inject(ViewerStore);
  private readonly layout = inject(LayoutStore);
  private readonly notices = inject(NoticeService);

  readonly active = signal(false);
  readonly dockTab = signal<DockTab>('info');
  readonly editSubTab = signal<EditSubTab>('basic');
  readonly soloSections = computed(() => this.settings.values()['editor.soloSections']);
  readonly photoId = signal<string | null>(null);
  readonly ops = signal<readonly EditOp[]>([]);
  readonly selectedOpId = signal<string | null>(null);
  readonly compareMode = signal<CompareMode>('off');
  /** Momentary press-and-hold Original peek (button hold or `Option`/`Alt` key). */
  readonly peekOriginal = signal(false);
  /** Active comparison mode taking momentary peek into account. */
  readonly effectiveCompareMode = computed<CompareMode>(() =>
    this.peekOriginal() ? 'original' : this.compareMode(),
  );
  readonly splitPos = signal(0.5);
  readonly cropMode = signal(false);
  /** Stable initial crop snapshot captured once on `openCrop()` for the overlay's `[initial]` input. */
  readonly cropInitial = signal<CropParams>(DEFAULT_CROP_PARAMS);
  /** Transient straighten angle preview while the crop overlay is open. */
  readonly cropPreview = signal<CropParams | null>(null);
  readonly loading = signal(false);
  readonly dirty = signal(false);
  readonly saving = signal(false);
  readonly saveError = signal<string | null>(null);
  readonly liveHistogramBins = signal<Bins | null>(null);

  // Masks UI & stage tool state (E35–E39)
  readonly maskSectionOpen = signal(false);
  readonly maskSectionFocusTick = signal(0);
  readonly activeMaskId = signal<string | null>(null);
  readonly maskTool = signal<MaskToolMode>('none');
  readonly teethSeedTargetMaskId = signal<string | null>(null);
  readonly eyesSeedTargetMaskId = signal<string | null>(null);
  readonly brushRadius = signal(0.025);
  readonly brushSoftness = signal(0.6);
  readonly brushAutoMask = signal(false);
  readonly brushAutoMaskStrength = signal(70);
  readonly brushAutoMaskTolerance = signal(DEFAULT_AUTO_MASK_TOLERANCE);
  readonly maskOverlayVisible = signal(false);
  readonly maskOverlayStyle = signal<MaskOverlayStyle>('red');
  readonly maskDetecting = signal(false);
  readonly hoveredShapeId = signal<string | null>(null);

  // Spot Heal UI & stage tool state (E43)
  readonly spotSectionOpen = signal(false);
  readonly spotHealMode = signal(false);
  readonly spotPinsVisible = signal(true);
  readonly selectedSpotId = signal<string | null>(null);
  readonly spotMode = signal<SpotHealMode>('heal');
  readonly spotRadius = signal(0.015);
  readonly spotFeather = signal(DEFAULT_SPOT_FEATHER);
  readonly spotOpacity = signal(DEFAULT_SPOT_OPACITY);
  readonly spotDetecting = signal(false);

  // Hair & Line Heal UI & stage tool state (`A80`, `E50`)
  readonly lineHealSectionOpen = signal(false);
  readonly lineHealMode = signal(false);
  readonly selectedLineStrokeId = signal<string | null>(null);
  readonly lineMode = signal<SpotHealMode>('heal');
  readonly lineWidth = signal(0.008);
  readonly lineFeather = signal(DEFAULT_LINE_HEAL_FEATHER);
  readonly lineOpacity = signal(DEFAULT_LINE_HEAL_OPACITY);

  // Face Contour UI state (A75, Design 010 M5)
  readonly contourSectionOpen = signal(false);
  readonly selectedContourFaceId = signal<string | null>(null);
  readonly contourDetecting = signal(false);

  // Portrait Studio UI state (`Shift+p`, E45, A78, Design 010 M6)
  readonly portraitSectionOpen = signal(false);
  readonly portraitMode = signal<'quick' | 'pro'>('quick');
  readonly portraitIntensity = signal(60);
  readonly portraitStyle = signal<PortraitStyle>('natural');
  readonly portraitFaces = signal<readonly DetectedMaskRegion[]>([]);
  readonly portraitSelectedFaces = signal<readonly number[]>([]);
  readonly portraitQuickToggles = signal({
    blemishes: true,
    skin: true,
    underEyes: true,
    eyes: true,
    teeth: true,
  });
  readonly portraitBusy = signal(false);
  readonly portraitBatchBusy = signal(false);
  readonly portraitSectionFocusTick = signal(0);

  // 3-Way Color Grading section state (`Shift+k`, `A85`, `E55`)
  readonly colorGradingSectionOpen = signal(false);
  readonly colorGradingSectionFocusTick = signal(0);

  // Auto-Headshot Framing state (`Shift+a`, `A83`, `E53`)
  readonly headshotPreset = signal<HeadshotPreset>('square1x1');
  readonly headshotEyeLine = signal(0.36);
  readonly headshotFaceScale = signal(0.34);
  readonly headshotStraighten = signal(true);
  readonly headshotBusy = signal(false);

  // Series Look Match state (`A84`, `E54`)
  readonly seriesReference = signal<{
    readonly scanId: string;
    readonly photoId: string;
    readonly name: string;
  } | null>(null);
  readonly seriesMatchExposure = signal(true);
  readonly seriesMatchWhiteBalance = signal(true);
  readonly seriesStrength = signal(85);
  readonly seriesBusy = signal(false);

  // Portrait Bokeh / Subject Separation state (`A86`)
  readonly bokehSectionOpen = signal(false);
  readonly bokehBusy = signal(false);

  private readonly history = new EditHistory();
  private readonly historyTick = signal(0);

  readonly canUndo = computed(() => {
    this.historyTick();
    return this.library.writable() && this.history.canUndo;
  });
  readonly canRedo = computed(() => {
    this.historyTick();
    return this.library.writable() && this.history.canRedo;
  });
  readonly writable = this.library.writable;
  readonly activeOpCount = computed(() => activeKnownOpCount(this.ops()));
  readonly hasKnownOps = computed(() => this.ops().some((o) => o.op !== '' && o.enabled));
  readonly hasAnyOps = computed(() => this.ops().length > 0);
  readonly maskOps = computed(() => this.ops().filter((o) => o.op === 'masked'));
  readonly activeSpotOp = computed<EditOp | null>(() => {
    const sel = this.selectedOpId();
    const list = this.ops();
    if (sel) {
      const found = list.find((o) => o.id === sel && o.op === 'spotHeal');
      if (found) return found;
    }
    return list.find((o) => o.op === 'spotHeal') ?? null;
  });

  readonly activeBokehOp = computed<EditOp | null>(() => {
    const sel = this.selectedOpId();
    const list = this.ops();
    if (sel) {
      const found = list.find((o) => o.id === sel && o.op === 'portraitBokeh');
      if (found) return found;
    }
    return list.find((o) => o.op === 'portraitBokeh') ?? null;
  });

  readonly bokehParams = computed(() => {
    const op = this.activeBokehOp();
    const p = op?.params ?? {};
    const num = (k: string, d: number) =>
      typeof p[k] === 'number' && Number.isFinite(p[k]) ? (p[k] as number) : d;
    return {
      blur: num('blur', 0),
      radius: num('radius', 3.0),
      bgExposure: num('bgExposure', 0),
      bgSaturation: num('bgSaturation', 0),
      edgeFeather: num('edgeFeather', 0.35),
    };
  });
  readonly activeSpots = computed<readonly SpotHealEntry[]>(() => readSpots(this.activeSpotOp()));
  readonly hasSpots = computed(() => this.activeSpots().length > 0);
  readonly selectedSpot = computed<SpotHealEntry | null>(() => {
    const id = this.selectedSpotId();
    const spots = this.activeSpots();
    return (id ? spots.find((s) => s.id === id) : undefined) ?? null;
  });
  readonly activeLineHealOp = computed<EditOp | null>(() => {
    const sel = this.selectedOpId();
    const list = this.ops();
    if (sel) {
      const found = list.find((o) => o.id === sel && o.op === 'lineHeal');
      if (found) return found;
    }
    return list.find((o) => o.op === 'lineHeal') ?? null;
  });
  readonly activeLineStrokes = computed<readonly LineHealStroke[]>(() =>
    readLineStrokes(this.activeLineHealOp()),
  );
  readonly hasLineStrokes = computed(() => this.activeLineStrokes().length > 0);
  readonly selectedLineStroke = computed<LineHealStroke | null>(() => {
    const id = this.selectedLineStrokeId();
    const strokes = this.activeLineStrokes();
    return (id ? strokes.find((s) => s.id === id) : undefined) ?? null;
  });
  readonly activeContourOp = computed<EditOp | null>(() => {
    const sel = this.selectedOpId();
    const list = this.ops();
    if (sel) {
      const found = list.find((o) => o.id === sel && o.op === 'faceContour');
      if (found) return found;
    }
    return list.find((o) => o.op === 'faceContour') ?? null;
  });
  readonly contourFaces = computed<readonly FaceContourFace[]>(() =>
    readContourFaces(this.activeContourOp()),
  );
  readonly activeContourFace = computed<FaceContourFace | null>(() => {
    const faces = this.contourFaces();
    if (faces.length === 0) return null;
    const sel = this.selectedContourFaceId();
    return (sel ? faces.find((f) => f.id === sel) : undefined) ?? faces[0];
  });
  readonly activeMask = computed<EditOp | null>(() => {
    const id = this.activeMaskId();
    return id ? (this.ops().find((o) => o.id === id && o.op === 'masked') ?? null) : null;
  });
  readonly activeMaskOverlay = computed<MaskOverlayOptions | null>(() => {
    if (!this.maskOverlayVisible() || this.effectiveCompareMode() === 'original') return null;
    const active = this.activeMask();
    return active ? { opId: active.id, style: this.maskOverlayStyle() } : null;
  });

  /** Ops rendered on the live canvas (excludes the active crop op while adjusting crop frame). */
  readonly renderOps = computed<readonly EditOp[]>(() => {
    if (this.effectiveCompareMode() === 'original') return [];
    const current = this.ops();
    if (!this.cropMode()) return current;
    const cropId = this.editingCropOpId();
    const preview = this.cropPreview();
    const base = cropId ? current.filter((o) => o.id !== cropId) : current;
    if (preview && Math.abs(preview.angle) > 1e-4) {
      return [
        ...base,
        {
          id: '__crop_preview__',
          op: 'crop',
          enabled: true,
          params: { x: 0, y: 0, width: 1, height: 1, angle: preview.angle },
        },
      ];
    }
    return base;
  });

  private readonly editingCropOpId = signal<string | null>(null);
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private loadedScanId: string | null = null;
  private loadedPhotoId: string | null = null;
  private loadSeq = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.saveTimer);
    });

    // Follow viewer open/close & current photo changes.
    effect(() => {
      const open = this.viewer.open();
      const active = this.active();
      const scanId = this.photos.opened()?.scanId ?? null;
      const photo = this.viewer.photo();
      const nextPhotoId = photo?.id ?? null;

      untracked(() => {
        if (!open) {
          if (active || this.dirty()) {
            void this.closeEditor(false);
          } else {
            this.dockTab.set('info');
            this.liveHistogramBins.set(null);
          }
          return;
        }
        if (!active) return;

        if (nextPhotoId !== this.loadedPhotoId || scanId !== this.loadedScanId) {
          // Flush any pending unsaved edits for the previous photo right away.
          void this.flushSave();
          const switchingPhoto = this.loadedPhotoId !== null;
          this.cropMode.set(false);
          this.cropInitial.set(DEFAULT_CROP_PARAMS);
          this.cropPreview.set(null);
          this.editingCropOpId.set(null);
          this.compareMode.set('off');
          this.peekOriginal.set(false);
          this.selectedOpId.set(null);
          if (switchingPhoto) this.resetMaskUiState();
          this.liveHistogramBins.set(null);
          this.history.reset();
          this.bumpHistory();
          this.photoId.set(nextPhotoId);
          if (scanId && nextPhotoId) {
            void this.loadPhoto(scanId, nextPhotoId);
          } else {
            this.loadedScanId = scanId;
            this.loadedPhotoId = nextPhotoId;
            this.ops.set([]);
            this.dirty.set(false);
          }
        }
      });
    });
  }

  // ---- Lifecycle & Dock Tabs ----------------------------------------------------------------

  openEditor(tab: 'edit' | 'actions' = 'edit'): void {
    if (!this.viewer.open()) return;
    this.dockTab.set(tab);
    this.active.set(true);
    this.layout.show('inspector');
  }

  toggleEditor(): void {
    if (!this.viewer.open()) return;
    if (this.active() && this.layout.inspector()) {
      void this.closeEditor(true);
    } else {
      this.openEditor('edit');
    }
  }

  setDockTab(tab: DockTab): void {
    this.dockTab.set(tab);
    if (tab !== 'info' && this.viewer.open()) {
      this.active.set(true);
      this.layout.show('inspector');
    } else if (tab === 'info' && this.dirty()) {
      void this.flushSave();
    }
  }

  setEditSubTab(tab: EditSubTab): void {
    this.editSubTab.set(tab);
    if (
      tab === 'portrait' &&
      !this.portraitSectionOpen() &&
      !this.bokehSectionOpen() &&
      !this.contourSectionOpen()
    ) {
      this.portraitSectionOpen.set(true);
    } else if (tab === 'retouch' && !this.spotSectionOpen() && !this.lineHealSectionOpen()) {
      this.spotSectionOpen.set(true);
    } else if (tab === 'masks') {
      this.maskSectionOpen.set(true);
    }
  }

  toggleSoloSections(): void {
    this.settings.set('editor.soloSections', !this.soloSections());
  }

  async closeEditor(hideInspector = false): Promise<void> {
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
    this.compareMode.set('off');
    this.peekOriginal.set(false);
    await this.flushSave();
    this.active.set(false);
    this.dockTab.set('info');
    this.liveHistogramBins.set(null);
    this.loadedPhotoId = null;
    this.loadedScanId = null;
    this.photoId.set(null);
    this.ops.set([]);
    this.selectedOpId.set(null);
    this.resetMaskUiState();
    this.history.reset();
    this.bumpHistory();
    if (hideInspector) this.layout.hide('inspector');
  }

  // ---- Compare & Crop Mode ------------------------------------------------------------------

  toggleCompare(): void {
    if (!this.viewer.open()) return;
    if (!this.active()) this.openEditor('edit');
    this.peekOriginal.set(false);
    this.compareMode.update((m) => (m === 'original' ? 'off' : 'original'));
  }

  toggleSplitCompare(): void {
    if (!this.viewer.open()) return;
    if (!this.active()) this.openEditor('edit');
    this.peekOriginal.set(false);
    this.compareMode.update((m) => (m === 'split' ? 'off' : 'split'));
  }

  /** Temporarily previews the unedited original while a button or `Option`/`Alt` is held. */
  setPeekOriginal(active: boolean): void {
    if (!active) {
      if (this.peekOriginal()) this.peekOriginal.set(false);
      return;
    }
    if (!this.viewer.open() || !this.active() || this.cropMode()) return;
    if (!this.peekOriginal()) this.peekOriginal.set(true);
  }

  setSplitPos(pos: number): void {
    this.splitPos.set(Math.max(0.02, Math.min(0.98, pos)));
  }

  openCrop(): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active()) this.openEditor('edit');
    this.editSubTab.set('basic');
    this.exitMaskTool();
    this.exitSpotHeal();
    this.exitLineHeal();
    this.viewer.fit();
    this.compareMode.set('off');
    this.peekOriginal.set(false);
    const existing = this.findLastCropOp();
    const initial = this.initialCropParams();
    this.editingCropOpId.set(existing?.id ?? null);
    this.cropInitial.set(initial);
    this.cropPreview.set(initial);
    this.cropMode.set(true);
  }

  cancelCrop(): void {
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
  }

  updateCropPreview(params: CropParams): void {
    this.cropPreview.set(params);
  }

  applyCrop(params: CropParams): void {
    if (!this.writable()) return;
    const before = this.ops();
    const editingId = this.editingCropOpId();
    const cleanParams: Record<string, unknown> = {
      x: round4(params.x),
      y: round4(params.y),
      width: round4(params.width),
      height: round4(params.height),
      angle: round2(params.angle),
      ...(params.aspect ? { aspect: params.aspect } : {}),
    };
    let next: EditOp[];
    let activeId: string | null = null;
    if (isNeutralParams('crop', cleanParams)) {
      next = editingId ? removeOp(before, editingId) : [...before];
    } else if (editingId && before.some((o) => o.id === editingId)) {
      next = before.map((o) =>
        o.id === editingId ? { ...o, enabled: true, params: cleanParams } : o,
      );
      activeId = editingId;
    } else {
      const res = addOp(before, 'crop', cleanParams);
      next = res.ops;
      activeId = res.activeOpId;
    }
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
    this.applyDiscreteMutation(before, next, activeId);
  }

  initialCropParams(): CropParams {
    const existing = this.findLastCropOp();
    if (!existing) return DEFAULT_CROP_PARAMS;
    const p = existing.params;
    return {
      x: typeof p['x'] === 'number' ? p['x'] : 0,
      y: typeof p['y'] === 'number' ? p['y'] : 0,
      width: typeof p['width'] === 'number' ? p['width'] : 1,
      height: typeof p['height'] === 'number' ? p['height'] : 1,
      angle: typeof p['angle'] === 'number' ? p['angle'] : 0,
      aspect: typeof p['aspect'] === 'string' ? p['aspect'] : 'free',
    };
  }

  // ---- Action Chain Mutations ---------------------------------------------------------------

  sliderParams(opType: KnownOpType): Record<string, unknown> {
    return activeSliderParams(this.ops(), opType, this.selectedOpId());
  }

  beginGesture(): void {
    if (!this.writable()) return;
    this.history.beginGesture(this.ops());
  }

  updateSlider(opType: KnownOpType, params: Record<string, unknown>): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = upsertFromSlider(before, opType, params, this.selectedOpId());
    if (opsEqual(before, ops)) return;
    if (!this.history.inGesture) {
      this.history.record(before, ops);
      this.bumpHistory();
    }
    this.ops.set(ops);
    this.selectedOpId.set(activeOpId);
    this.markDirtyAndScheduleSave();
  }

  commitGesture(): void {
    if (!this.writable()) return;
    if (this.history.commitGesture(this.ops())) {
      this.bumpHistory();
    }
    if (this.dirty()) {
      this.scheduleSave();
    }
  }

  addStep(opType: KnownOpType, params: Record<string, unknown> = defaultParams(opType)): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = addOp(before, opType, params);
    this.applyDiscreteMutation(before, ops, activeOpId);
  }

  removeStep(id: string): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = removeOp(before, id);
    const nextSel = this.selectedOpId() === id ? null : this.selectedOpId();
    this.applyDiscreteMutation(before, next, nextSel);
  }

  toggleStep(id: string): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = toggleOp(before, id);
    this.applyDiscreteMutation(before, next, this.selectedOpId());
  }

  moveStep(id: string, toIndex: number): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = moveOp(before, id, toIndex);
    this.applyDiscreteMutation(before, next, id);
  }

  rotate(delta: 90 | 270): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = addRotateStep(before, delta);
    this.applyDiscreteMutation(before, ops, activeOpId);
  }

  flip(axis: 'horizontal' | 'vertical'): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = toggleFlipAxis(before, axis);
    this.applyDiscreteMutation(before, ops, activeOpId);
  }

  toggleMonochrome(): void {
    if (!this.writable()) return;
    const before = this.ops();
    const existing = before.find((o) => o.op === 'monochrome' && o.enabled);
    if (existing) {
      this.removeStep(existing.id);
    } else {
      const disabled = before.find((o) => o.op === 'monochrome' && !o.enabled);
      if (disabled) {
        this.toggleStep(disabled.id);
      } else {
        this.addStep('monochrome', defaultParams('monochrome'));
      }
    }
  }

  resetAll(): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = resetAllKnown(before);
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
    this.resetMaskUiState();
    this.applyDiscreteMutation(before, next, null);
  }

  // ---- Masks CRUD, tools & local detection (E35–E39) ----------------------------------------

  openMasksSection(selectMaskId?: string | null): void {
    if (!this.viewer.open()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.editSubTab.set('masks');
    this.maskSectionOpen.set(true);
    this.maskSectionFocusTick.update((n) => n + 1);
    if (selectMaskId !== undefined) {
      this.selectMask(selectMaskId);
    } else if (!this.activeMask()) {
      const last = this.maskOps().at(-1);
      if (last) this.selectMask(last.id);
    }
  }

  selectMask(opId: string | null): void {
    this.activeMaskId.set(opId);
    this.hoveredShapeId.set(null);
    if (opId !== null) {
      this.selectedOpId.set(opId);
    } else {
      this.exitMaskTool();
    }
  }

  setMaskTool(tool: MaskToolMode): void {
    if (tool !== 'none') {
      if (!this.writable()) return;
      this.cancelCrop();
      this.exitSpotHeal();
      this.exitLineHeal();
      this.compareMode.set('off');
    } else {
      this.teethSeedTargetMaskId.set(null);
      this.eyesSeedTargetMaskId.set(null);
    }
    this.maskTool.set(tool);
  }

  exitMaskTool(): void {
    this.maskTool.set('none');
    this.teethSeedTargetMaskId.set(null);
    this.eyesSeedTargetMaskId.set(null);
  }

  toggleMaskOverlay(): void {
    if (!this.viewer.open()) return;
    if (!this.active()) this.openEditor('edit');
    if (!this.activeMask()) {
      const last = this.maskOps().at(-1);
      if (last) this.activeMaskId.set(last.id);
    }
    if (!this.activeMask()) return;
    this.maskOverlayVisible.update((v) => !v);
  }

  cycleMaskOverlayStyle(): void {
    if (!this.viewer.open()) return;
    if (!this.active()) this.openEditor('edit');
    if (!this.activeMask()) {
      const last = this.maskOps().at(-1);
      if (last) this.activeMaskId.set(last.id);
    }
    if (!this.activeMask()) return;
    const idx = OVERLAY_STYLES.indexOf(this.maskOverlayStyle());
    this.maskOverlayStyle.set(OVERLAY_STYLES[(idx + 1) % OVERLAY_STYLES.length]);
    this.maskOverlayVisible.set(true);
  }

  adjustBrushRadius(direction: -1 | 1): void {
    const factor = direction > 0 ? 1.25 : 0.8;
    this.brushRadius.set(
      round4(clamp(this.brushRadius() * factor, MIN_BRUSH_RADIUS, MAX_BRUSH_RADIUS)),
    );
  }

  setBrushRadius(radius: number): void {
    if (!Number.isFinite(radius)) return;
    this.brushRadius.set(round4(clamp(radius, MIN_BRUSH_RADIUS, MAX_BRUSH_RADIUS)));
  }

  setBrushSoftness(softness: number): void {
    if (!Number.isFinite(softness)) return;
    this.brushSoftness.set(round2(clamp(softness, 0, 1)));
  }

  setBrushAutoMask(enabled: boolean): void {
    this.brushAutoMask.set(enabled);
  }

  setBrushAutoMaskStrength(strength: number): void {
    if (!Number.isFinite(strength)) return;
    this.brushAutoMaskStrength.set(Math.round(clamp(strength, 0, 100)));
  }

  setBrushAutoMaskTolerance(tolerance: number): void {
    if (!Number.isFinite(tolerance)) return;
    this.brushAutoMaskTolerance.set(
      round4(clamp(tolerance, MIN_AUTO_MASK_TOLERANCE, MAX_AUTO_MASK_TOLERANCE)),
    );
  }

  startTeethSeed(appendToMaskId: string | null = null): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.maskSectionOpen.set(true);
    this.cancelCrop();
    this.compareMode.set('off');
    this.eyesSeedTargetMaskId.set(null);
    this.teethSeedTargetMaskId.set(appendToMaskId);
    if (appendToMaskId) this.activeMaskId.set(appendToMaskId);
    this.maskTool.set('teethSeed');
  }

  startEyesSeed(appendToMaskId: string | null = null): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.maskSectionOpen.set(true);
    this.cancelCrop();
    this.compareMode.set('off');
    this.teethSeedTargetMaskId.set(null);
    this.eyesSeedTargetMaskId.set(appendToMaskId);
    if (appendToMaskId) this.activeMaskId.set(appendToMaskId);
    this.maskTool.set('eyesSeed');
  }

  async detectTeethAtSeed(x: number, y: number): Promise<void> {
    await this.detectTargetAtSeed('teeth', x, y);
  }

  async detectEyesAtSeed(x: number, y: number): Promise<void> {
    await this.detectTargetAtSeed('eyes', x, y);
  }

  private async detectTargetAtSeed(target: 'teeth' | 'eyes', x: number, y: number): Promise<void> {
    if (!this.writable() || this.maskDetecting()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    const targetId =
      target === 'teeth' ? this.teethSeedTargetMaskId() : this.eyesSeedTargetMaskId();
    const before = this.ops();
    const opsBefore = targetId
      ? before.slice(
          0,
          Math.max(
            0,
            before.findIndex((o) => o.id === targetId),
          ),
        )
      : before;

    this.maskDetecting.set(true);
    try {
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId,
        target,
        opsBefore,
        seeds: [{ x: clamp(x, 0, 1), y: clamp(y, 0, 1) }],
      });
      if (resp.regions.length === 0 || !resp.suggestedOp) {
        this.notices.show(
          target === 'teeth' ? EDITOR_TEXTS.maskNoTeethFound : EDITOR_TEXTS.maskNoEyesFound,
          'info',
        );
        return;
      }

      const current = this.ops();
      if (targetId && current.some((o) => o.id === targetId && o.op === 'masked')) {
        let next: EditOp[] = [...current];
        for (const r of resp.regions) {
          next = appendMaskShape(next, targetId, r.shape as unknown as MaskShape);
        }
        this.applyDiscreteMutation(current, next, targetId);
        this.activeMaskId.set(targetId);
      } else {
        const created: EditOp = {
          ...structuredClone(resp.suggestedOp),
          id: nextOpId(current),
          label:
            target === 'teeth'
              ? EDITOR_TEXTS.maskDefaultTeethLabel
              : EDITOR_TEXTS.maskDefaultEyesLabel,
        };
        const next = [...current, created];
        this.applyDiscreteMutation(current, next, created.id);
        this.activeMaskId.set(created.id);
      }
      this.exitMaskTool();
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.maskDetecting.set(false);
    }
  }

  async detectTeethAuto(): Promise<void> {
    await this.detectTargetAuto('teeth');
  }

  async detectEyesAuto(): Promise<void> {
    await this.detectTargetAuto('eyes');
  }

  async detectSkinAuto(): Promise<void> {
    await this.detectTargetAuto('skin');
  }

  async detectUnderEyesAuto(): Promise<void> {
    await this.detectTargetAuto('underEyes');
  }

  async detectWrinklesAuto(): Promise<void> {
    await this.detectTargetAuto('wrinkles');
  }

  async detectSkinToneAuto(): Promise<void> {
    await this.detectTargetAuto('skinTone');
  }

  async detectGlassesAuto(): Promise<void> {
    await this.detectTargetAuto('glasses');
  }

  async detectCatchlightAuto(): Promise<void> {
    await this.detectTargetAuto('catchlight');
  }

  private async detectTargetAuto(
    target:
      'teeth' | 'eyes' | 'skin' | 'skinTone' | 'underEyes' | 'wrinkles' | 'glasses' | 'catchlight',
  ): Promise<void> {
    if (!this.writable() || this.maskDetecting()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    const before = this.ops();
    this.maskDetecting.set(true);
    try {
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId,
        target,
        opsBefore: before,
      });
      if (resp.regions.length === 0 || !resp.suggestedOp) {
        const msgMap: Record<typeof target, string> = {
          teeth: EDITOR_TEXTS.maskAutoNoneFound,
          eyes: EDITOR_TEXTS.maskAutoEyesNoneFound,
          skin: EDITOR_TEXTS.maskAutoSkinNoneFound,
          skinTone: EDITOR_TEXTS.maskAutoSkinToneNoneFound,
          underEyes: EDITOR_TEXTS.maskAutoUnderEyesNoneFound,
          wrinkles: EDITOR_TEXTS.maskAutoWrinklesNoneFound,
          glasses: EDITOR_TEXTS.maskAutoGlassesNoneFound,
          catchlight: EDITOR_TEXTS.maskAutoCatchlightNoneFound,
        };
        this.notices.show(msgMap[target], 'info');
        return;
      }
      const current = this.ops();
      const labelMap: Record<typeof target, string> = {
        teeth: EDITOR_TEXTS.maskDefaultTeethLabel,
        eyes: EDITOR_TEXTS.maskDefaultEyesLabel,
        skin: EDITOR_TEXTS.maskDefaultSkinLabel,
        skinTone: EDITOR_TEXTS.maskDefaultSkinToneLabel,
        underEyes: EDITOR_TEXTS.maskDefaultUnderEyesLabel,
        wrinkles: EDITOR_TEXTS.maskDefaultWrinklesLabel,
        glasses: EDITOR_TEXTS.maskDefaultGlassesLabel,
        catchlight: EDITOR_TEXTS.maskDefaultCatchlightLabel,
      };
      const created: EditOp = {
        ...structuredClone(resp.suggestedOp),
        id: nextOpId(current),
        label: labelMap[target],
      };
      const next = insertCanonicalRetouchOp(current, created);
      this.applyDiscreteMutation(current, next, created.id);
      this.activeMaskId.set(created.id);
      this.editSubTab.set('masks');
      this.maskSectionOpen.set(true);
      this.exitMaskTool();
    } catch (e) {
      const fsErr = toFsError(e);
      this.notices.show(describeFsError(fsErr), 'error');
      if (fsErr.code === 'detection_unavailable') {
        if (target === 'teeth') this.startTeethSeed(null);
        else if (target === 'eyes') this.startEyesSeed(null);
      }
    } finally {
      this.maskDetecting.set(false);
    }
  }

  createBrushMask(): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    const before = this.ops();
    const label = EDITOR_TEXTS.maskDefaultLabel(this.maskOps().length + 1);
    const { ops, activeOpId } = createMaskedOp(before, {
      role: 'custom',
      label,
      shapes: [],
      ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: 0.3 } }],
    });
    this.applyDiscreteMutation(before, ops, activeOpId);
    this.activeMaskId.set(activeOpId);
    this.editSubTab.set('masks');
    this.maskSectionOpen.set(true);
    this.setMaskTool('brushAdd');
  }

  createRadialMask(): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    const before = this.ops();
    const label = EDITOR_TEXTS.maskDefaultLabel(this.maskOps().length + 1);
    const shape: MaskShape = {
      id: nextMaskShapeId(),
      kind: 'radial',
      mode: 'add',
      enabled: true,
      strength: 1,
      cx: 0.5,
      cy: 0.5,
      rx: 0.32,
      ry: 0.32,
      angle: 0,
      feather: 0.5,
    };
    const { ops, activeOpId } = createMaskedOp(before, {
      role: 'custom',
      label,
      shapes: [shape],
      ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: -0.4 } }],
    });
    this.applyDiscreteMutation(before, ops, activeOpId);
    this.activeMaskId.set(activeOpId);
    this.editSubTab.set('masks');
    this.maskSectionOpen.set(true);
    this.setMaskTool('radial');
  }

  createLinearMask(): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    const before = this.ops();
    const label = EDITOR_TEXTS.maskDefaultLabel(this.maskOps().length + 1);
    const shape: MaskShape = {
      id: nextMaskShapeId(),
      kind: 'linear',
      mode: 'add',
      enabled: true,
      strength: 1,
      x0: 0.5,
      y0: 0.05,
      x1: 0.5,
      y1: 0.55,
    };
    const { ops, activeOpId } = createMaskedOp(before, {
      role: 'custom',
      label,
      shapes: [shape],
      ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: -0.4 } }],
    });
    this.applyDiscreteMutation(before, ops, activeOpId);
    this.activeMaskId.set(activeOpId);
    this.editSubTab.set('masks');
    this.maskSectionOpen.set(true);
    this.setMaskTool('linear');
  }

  updateMaskMeta(
    opId: string,
    patch: { opacity?: number; invert?: boolean; label?: string; range?: OklabRange | null },
  ): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = updateMaskedOp(before, opId, (op) => {
      const maskObj = { ...((op.params['mask'] as Record<string, unknown>) ?? {}) };
      if (patch.range !== undefined) {
        if (patch.range === null) delete maskObj['range'];
        else maskObj['range'] = structuredClone(patch.range);
      }
      return {
        ...op,
        ...(patch.label !== undefined ? { label: patch.label.trim() || undefined } : {}),
        params: {
          ...op.params,
          ...(patch.opacity !== undefined ? { opacity: clamp(patch.opacity, 0, 100) } : {}),
          ...(patch.invert !== undefined ? { invert: patch.invert } : {}),
          mask: maskObj,
        },
      };
    });
    this.applyLiveOrDiscreteMutation(before, next, opId);
  }

  updateMaskSubOp(opId: string, subOpType: KnownOpType, params: Record<string, unknown>): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = upsertMaskSubOp(before, opId, subOpType, params);
    this.applyLiveOrDiscreteMutation(before, next, opId);
  }

  updateMaskSubOps(
    opId: string,
    entries: readonly (readonly [KnownOpType, Record<string, unknown>])[],
  ): void {
    if (!this.writable() || entries.length === 0) return;
    const before = this.ops();
    let next: EditOp[] = [...before];
    for (const [subOpType, params] of entries) {
      next = upsertMaskSubOp(next, opId, subOpType, params);
    }
    this.applyLiveOrDiscreteMutation(before, next, opId);
  }

  appendShapeToMask(opId: string, shape: MaskShape): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = appendMaskShape(before, opId, shape);
    this.applyDiscreteMutation(before, next, opId);
  }

  updateShapeInMask(opId: string, shapeId: string, patch: Record<string, unknown>): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = updateMaskShape(before, opId, shapeId, patch);
    this.applyLiveOrDiscreteMutation(before, next, opId);
  }

  toggleShapeInMask(opId: string, shapeId: string): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = toggleMaskShape(before, opId, shapeId);
    this.applyDiscreteMutation(before, next, opId);
  }

  setMaskZoneEnabled(opId: string, prefix: string, enabled: boolean): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = setMaskShapesEnabledByPrefix(before, opId, prefix, enabled);
    this.applyDiscreteMutation(before, next, opId);
  }

  removeShapeFromMask(opId: string, shapeId: string): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = removeMaskShape(before, opId, shapeId);
    if (this.hoveredShapeId() === shapeId) this.hoveredShapeId.set(null);
    this.applyDiscreteMutation(before, next, opId);
  }

  deleteMask(opId: string): void {
    if (!this.writable()) return;
    if (this.activeMaskId() === opId) {
      this.activeMaskId.set(null);
      this.exitMaskTool();
    }
    this.removeStep(opId);
  }

  maskShapesOf(opId: string): readonly MaskShape[] {
    const op = this.ops().find((o) => o.id === opId && o.op === 'masked');
    return op ? readMaskShapes(op) : [];
  }

  // ---- Spot Heal CRUD, interactive tool & auto-blemish scan (E41, E43) ----------------------

  openSpotHeal(): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.cancelCrop();
    this.exitMaskTool();
    this.exitLineHeal();
    this.compareMode.set('off');
    this.editSubTab.set('retouch');
    this.spotSectionOpen.set(true);
    this.spotHealMode.set(true);
    this.spotPinsVisible.set(true);
    const existing = this.activeSpotOp();
    if (existing) {
      this.selectedOpId.set(existing.id);
      if (!this.selectedSpotId()) {
        const last = readSpots(existing).at(-1);
        if (last) this.selectedSpotId.set(last.id);
      }
    }
  }

  exitSpotHeal(): void {
    this.spotHealMode.set(false);
  }

  toggleSpotHeal(): void {
    if (this.spotHealMode()) this.exitSpotHeal();
    else this.openSpotHeal();
  }

  toggleSpotPins(): void {
    if (!this.viewer.open()) return;
    this.spotPinsVisible.update((v) => !v);
  }

  selectSpot(spotId: string | null): void {
    this.selectedSpotId.set(spotId);
    const sp = spotId ? this.activeSpots().find((s) => s.id === spotId) : null;
    if (sp) {
      this.spotMode.set(sp.mode ?? 'heal');
      this.spotRadius.set(sp.radius);
      this.spotFeather.set(sp.feather ?? DEFAULT_SPOT_FEATHER);
      this.spotOpacity.set(sp.opacity ?? DEFAULT_SPOT_OPACITY);
    }
  }

  adjustSpotRadius(direction: -1 | 1): void {
    const factor = direction > 0 ? 1.25 : 0.8;
    const next = round4(clamp(this.spotRadius() * factor, MIN_SPOT_RADIUS, MAX_SPOT_RADIUS));
    this.setSpotRadius(next);
  }

  setSpotRadius(radius: number): void {
    if (!Number.isFinite(radius)) return;
    const clamped = round4(clamp(radius, MIN_SPOT_RADIUS, MAX_SPOT_RADIUS));
    this.spotRadius.set(clamped);
    const sel = this.selectedSpotId();
    if (sel && this.writable()) this.updateSpot(sel, { radius: clamped });
  }

  setSpotMode(mode: SpotHealMode): void {
    this.spotMode.set(mode);
    const sel = this.selectedSpotId();
    if (sel && this.writable()) this.updateSpot(sel, { mode });
  }

  setSpotFeather(feather: number): void {
    if (!Number.isFinite(feather)) return;
    const clamped = round2(clamp(feather, 0, 1));
    this.spotFeather.set(clamped);
    const sel = this.selectedSpotId();
    if (sel && this.writable()) this.updateSpot(sel, { feather: clamped });
  }

  setSpotOpacity(opacity: number): void {
    if (!Number.isFinite(opacity)) return;
    const clamped = Math.round(clamp(opacity, 0, 100));
    this.spotOpacity.set(clamped);
    const sel = this.selectedSpotId();
    if (sel && this.writable()) this.updateSpot(sel, { opacity: clamped });
  }

  async addSpotAt(nx: number, ny: number): Promise<void> {
    if (!this.writable() || this.spotDetecting()) return;
    const tx = round4(clamp(nx, 0, 1));
    const ty = round4(clamp(ny, 0, 1));
    const userRadius = this.spotRadius();
    let sx = round4(
      tx > 0.5 ? Math.max(0.02, tx - userRadius * 2.4) : Math.min(0.98, tx + userRadius * 2.4),
    );
    let sy = ty;

    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (scanId && photoId) {
      const existingOp = this.activeSpotOp();
      const before = this.ops();
      const cut = existingOp ? before.findIndex((o) => o.id === existingOp.id) : before.length;
      const opsBefore = cut >= 0 ? before.slice(0, cut) : before;
      this.spotDetecting.set(true);
      try {
        const resp = await this.sidecar.detectPortraitMasks({
          scanId,
          photoId,
          target: 'blemishes',
          opsBefore,
          seeds: [{ x: tx, y: ty }],
        });
        const firstShape = resp.regions[0]?.shape;
        const srcArr = firstShape?.['source'];
        if (
          Array.isArray(srcArr) &&
          srcArr.length === 2 &&
          typeof srcArr[0] === 'number' &&
          typeof srcArr[1] === 'number'
        ) {
          sx = round4(clamp(srcArr[0], -0.2, 1.2));
          sy = round4(clamp(srcArr[1], -0.2, 1.2));
        }
      } catch {
        // Fallback offset already set so 1-click healing remains instant and resilient.
      } finally {
        this.spotDetecting.set(false);
      }
    }

    const current = this.ops();
    const spot: SpotHealEntry = {
      id: nextSpotId(this.activeSpots()),
      enabled: true,
      mode: this.spotMode(),
      target: [tx, ty],
      source: [sx, sy],
      radius: userRadius,
      feather: this.spotFeather(),
      opacity: this.spotOpacity(),
    };
    const res = appendSpotToChain(current, spot, EDITOR_TEXTS.spotDefaultOpLabel);
    this.applyDiscreteMutation(current, res.ops, res.opId);
    this.selectedSpotId.set(res.spotId);
  }

  async scanBlemishesAuto(): Promise<void> {
    if (!this.writable() || this.spotDetecting()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    const existingOp = this.activeSpotOp();
    const before = this.ops();
    const cut = existingOp ? before.findIndex((o) => o.id === existingOp.id) : before.length;
    const opsBefore = cut >= 0 ? before.slice(0, cut) : before;

    this.spotDetecting.set(true);
    try {
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId,
        target: 'blemishes',
        opsBefore,
      });
      const detectedSpots = resp.regions.map((r) => r.shape as unknown as SpotHealEntry);
      if (detectedSpots.length === 0) {
        this.notices.show(EDITOR_TEXTS.spotAutoNoneFound, 'info');
        return;
      }

      const current = this.ops();
      const targetOp = this.activeSpotOp();
      let next: EditOp[];
      let opId: string;
      let lastSpotId: string | null = null;
      if (targetOp) {
        let cur = [...current];
        opId = targetOp.id;
        for (const sp of detectedSpots) {
          const res = appendSpotToChain(cur, sp, EDITOR_TEXTS.spotDefaultOpLabel);
          cur = res.ops;
          opId = res.opId;
          lastSpotId = res.spotId;
        }
        next = cur;
      } else {
        const created: EditOp = {
          id: nextOpId(current),
          op: 'spotHeal',
          enabled: true,
          label: EDITOR_TEXTS.spotDefaultOpLabel,
          params: { spots: structuredClone(detectedSpots) },
        };
        next = insertCanonicalRetouchOp(current, created);
        opId = created.id;
        lastSpotId = detectedSpots.at(-1)?.id ?? null;
      }
      this.applyDiscreteMutation(current, next, opId);
      this.spotSectionOpen.set(true);
      this.spotPinsVisible.set(true);
      this.selectedSpotId.set(lastSpotId);
      this.notices.show(EDITOR_TEXTS.spotAutoAdded(detectedSpots.length), 'info');
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.spotDetecting.set(false);
    }
  }

  updateSpot(spotId: string, patch: Partial<SpotHealEntry>): void {
    const op = this.activeSpotOp();
    if (!op || !this.writable()) return;
    const before = this.ops();
    const next = updateSpotInOp(before, op.id, spotId, patch);
    this.applyLiveOrDiscreteMutation(before, next, op.id);
  }

  toggleSpot(spotId: string): void {
    const spot = this.activeSpots().find((s) => s.id === spotId);
    if (!spot) return;
    this.updateSpot(spotId, { enabled: spot.enabled === false });
  }

  removeSpot(spotId: string): void {
    const op = this.activeSpotOp();
    if (!op || !this.writable()) return;
    const before = this.ops();
    const next = removeSpotFromOp(before, op.id, spotId);
    if (this.selectedSpotId() === spotId) {
      const nextOp = next.find((o) => o.id === op.id);
      this.selectedSpotId.set(readSpots(nextOp).at(-1)?.id ?? null);
    }
    const nextSel = next.some((o) => o.id === op.id) ? op.id : null;
    this.applyDiscreteMutation(before, next, nextSel);
  }

  clearAllSpots(): void {
    const op = this.activeSpotOp();
    if (!op || !this.writable()) return;
    this.selectedSpotId.set(null);
    this.removeStep(op.id);
  }

  // ---- Hair & Line Heal CRUD & interactive tool (`A80`, `E50`) ------------------------------

  openLineHeal(): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.cancelCrop();
    this.exitMaskTool();
    this.exitSpotHeal();
    this.compareMode.set('off');
    this.editSubTab.set('retouch');
    this.lineHealSectionOpen.set(true);
    this.lineHealMode.set(true);
    const existing = this.activeLineHealOp();
    if (existing) {
      this.selectedOpId.set(existing.id);
      if (!this.selectedLineStrokeId()) {
        const last = readLineStrokes(existing).at(-1);
        if (last) this.selectedLineStrokeId.set(last.id);
      }
    }
  }

  exitLineHeal(): void {
    this.lineHealMode.set(false);
  }

  toggleLineHeal(): void {
    if (this.lineHealMode()) this.exitLineHeal();
    else this.openLineHeal();
  }

  selectLineStroke(strokeId: string | null): void {
    this.selectedLineStrokeId.set(strokeId);
    const st = strokeId ? this.activeLineStrokes().find((s) => s.id === strokeId) : null;
    if (st) {
      this.lineMode.set(st.mode ?? 'heal');
      this.lineWidth.set(st.width);
      this.lineFeather.set(st.feather ?? DEFAULT_LINE_HEAL_FEATHER);
      this.lineOpacity.set(st.opacity ?? DEFAULT_LINE_HEAL_OPACITY);
    }
  }

  adjustLineWidth(direction: -1 | 1): void {
    const factor = direction > 0 ? 1.25 : 0.8;
    const next = round4(clamp(this.lineWidth() * factor, MIN_LINE_WIDTH, MAX_LINE_WIDTH));
    this.setLineWidth(next);
  }

  setLineWidth(width: number): void {
    if (!Number.isFinite(width)) return;
    const clamped = round4(clamp(width, MIN_LINE_WIDTH, MAX_LINE_WIDTH));
    this.lineWidth.set(clamped);
    const sel = this.selectedLineStrokeId();
    if (sel && this.writable()) this.updateLineStroke(sel, { width: clamped });
  }

  setLineMode(mode: SpotHealMode): void {
    this.lineMode.set(mode);
    const sel = this.selectedLineStrokeId();
    if (sel && this.writable()) this.updateLineStroke(sel, { mode });
  }

  setLineFeather(feather: number): void {
    if (!Number.isFinite(feather)) return;
    const clamped = round2(clamp(feather, 0, 1));
    this.lineFeather.set(clamped);
    const sel = this.selectedLineStrokeId();
    if (sel && this.writable()) this.updateLineStroke(sel, { feather: clamped });
  }

  setLineOpacity(opacity: number): void {
    if (!Number.isFinite(opacity)) return;
    const clamped = Math.round(clamp(opacity, 0, 100));
    this.lineOpacity.set(clamped);
    const sel = this.selectedLineStrokeId();
    if (sel && this.writable()) this.updateLineStroke(sel, { opacity: clamped });
  }

  addLineStroke(
    points: readonly (readonly [number, number])[],
    offset: readonly [number, number],
  ): void {
    if (!this.writable() || points.length < 2) return;
    const cleanPts: [number, number][] = points
      .slice(0, 64)
      .map(([x, y]) => [round4(clamp(x, -0.25, 1.25)), round4(clamp(y, -0.25, 1.25))]);
    const cleanOff: [number, number] = [
      round4(clamp(offset[0], -0.5, 0.5)),
      round4(clamp(offset[1], -0.5, 0.5)),
    ];
    const current = this.ops();
    const stroke: LineHealStroke = {
      id: nextLineStrokeId(this.activeLineStrokes()),
      enabled: true,
      mode: this.lineMode(),
      points: cleanPts,
      offset: cleanOff,
      width: this.lineWidth(),
      feather: this.lineFeather(),
      opacity: this.lineOpacity(),
    };
    const res = appendLineStrokeToChain(current, stroke, EDITOR_TEXTS.lineDefaultOpLabel);
    this.applyDiscreteMutation(current, res.ops, res.opId);
    this.selectedLineStrokeId.set(res.strokeId);
  }

  updateLineStroke(strokeId: string, patch: Partial<LineHealStroke>): void {
    const op = this.activeLineHealOp();
    if (!op || !this.writable()) return;
    const before = this.ops();
    const next = updateLineStrokeInOp(before, op.id, strokeId, patch);
    this.applyLiveOrDiscreteMutation(before, next, op.id);
  }

  toggleLineStroke(strokeId: string): void {
    const st = this.activeLineStrokes().find((s) => s.id === strokeId);
    if (!st) return;
    this.updateLineStroke(strokeId, { enabled: st.enabled === false });
  }

  removeLineStroke(strokeId: string): void {
    const op = this.activeLineHealOp();
    if (!op || !this.writable()) return;
    const before = this.ops();
    const next = removeLineStrokeFromOp(before, op.id, strokeId);
    if (this.selectedLineStrokeId() === strokeId) {
      const nextOp = next.find((o) => o.id === op.id);
      this.selectedLineStrokeId.set(readLineStrokes(nextOp).at(-1)?.id ?? null);
    }
    const nextSel = next.some((o) => o.id === op.id) ? op.id : null;
    this.applyDiscreteMutation(before, next, nextSel);
  }

  clearAllLineStrokes(): void {
    const op = this.activeLineHealOp();
    if (!op || !this.writable()) return;
    this.selectedLineStrokeId.set(null);
    this.removeStep(op.id);
  }

  // ---- Face Contour detection & semantic landmark sliders (A75, Design 010 M5) ---------------

  openContourSection(): void {
    if (!this.viewer.open()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.editSubTab.set('portrait');
    this.contourSectionOpen.set(true);
  }

  selectContourFace(faceId: string): void {
    this.selectedContourFaceId.set(faceId);
  }

  async detectFaceContourAuto(): Promise<void> {
    if (!this.writable() || this.contourDetecting()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    const before = this.ops();
    const existingContour = this.activeContourOp();
    const opsBefore = existingContour
      ? before.slice(
          0,
          Math.max(
            0,
            before.findIndex((o) => o.id === existingContour.id),
          ),
        )
      : before;

    this.contourDetecting.set(true);
    try {
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId,
        target: 'faceContour',
        opsBefore,
      });
      if (resp.regions.length === 0 || !resp.suggestedOp) {
        this.notices.show(EDITOR_TEXTS.contourNoneFound, 'info');
        return;
      }
      const current = this.ops();
      const detectedFaces = readContourFaces(resp.suggestedOp);
      if (existingContour && current.some((o) => o.id === existingContour.id)) {
        // Refresh anchors while preserving existing slider values by face index.
        const prevFaces = readContourFaces(existingContour);
        const merged = detectedFaces.map((f, idx) => ({
          ...structuredClone(f),
          ...(prevFaces[idx]?.sliders ? { sliders: structuredClone(prevFaces[idx].sliders) } : {}),
          ...(prevFaces[idx]?.enabled !== undefined ? { enabled: prevFaces[idx].enabled } : {}),
        }));
        const next = current.map((o) =>
          o.id === existingContour.id
            ? { ...o, enabled: true, params: { ...o.params, faces: merged } }
            : o,
        );
        this.applyDiscreteMutation(current, next, existingContour.id);
        this.selectedContourFaceId.set(merged[0]?.id ?? null);
      } else {
        const created: EditOp = {
          ...structuredClone(resp.suggestedOp),
          id: nextOpId(current),
          label: EDITOR_TEXTS.contourDefaultOpLabel,
        };
        const next = insertCanonicalRetouchOp(current, created);
        this.applyDiscreteMutation(current, next, created.id);
        this.selectedContourFaceId.set(detectedFaces[0]?.id ?? null);
      }
      this.editSubTab.set('portrait');
      this.contourSectionOpen.set(true);
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.contourDetecting.set(false);
    }
  }

  updateContourSlider(faceId: string, key: FaceContourSliderKey, value: number): void {
    const op = this.activeContourOp();
    if (!op || !this.writable() || !Number.isFinite(value)) return;
    const clamped = clamp(value, -100, 100);
    const before = this.ops();
    const faces = readContourFaces(op).map((f) => {
      if (f.id !== faceId) return f;
      const nextSliders: Record<string, number> = { ...(f.sliders ?? {}) };
      if (Math.abs(clamped) < 1e-4) {
        delete nextSliders[key];
      } else {
        nextSliders[key] = clamped;
      }
      return { ...f, enabled: true, sliders: nextSliders };
    });
    const next = before.map((o) =>
      o.id === op.id ? { ...o, enabled: true, params: { ...o.params, faces } } : o,
    );
    this.applyLiveOrDiscreteMutation(before, next, op.id);
  }

  toggleContourFace(faceId: string): void {
    const op = this.activeContourOp();
    if (!op || !this.writable()) return;
    const before = this.ops();
    const faces = readContourFaces(op).map((f) =>
      f.id === faceId ? { ...f, enabled: f.enabled === false } : f,
    );
    const next = before.map((o) => (o.id === op.id ? { ...o, params: { ...o.params, faces } } : o));
    this.applyDiscreteMutation(before, next, op.id);
  }

  resetContourFace(faceId: string): void {
    const op = this.activeContourOp();
    if (!op || !this.writable()) return;
    const before = this.ops();
    const faces = readContourFaces(op).map((f) => (f.id === faceId ? { ...f, sliders: {} } : f));
    const next = before.map((o) => (o.id === op.id ? { ...o, params: { ...o.params, faces } } : o));
    this.applyDiscreteMutation(before, next, op.id);
  }

  removeContourOp(): void {
    const op = this.activeContourOp();
    if (!op || !this.writable()) return;
    this.selectedContourFaceId.set(null);
    this.removeStep(op.id);
  }

  // ---- Portrait Studio: Quick & Pro Beauty, 1-click Variant & Smart Batch (`E45`, `A78`) ----

  openPortraitSection(): void {
    if (!this.viewer.open()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.editSubTab.set('portrait');
    this.portraitSectionOpen.set(true);
    this.portraitSectionFocusTick.update((n) => n + 1);
  }

  setPortraitQuickToggle(
    key: 'blemishes' | 'skin' | 'underEyes' | 'eyes' | 'teeth',
    value: boolean,
  ): void {
    this.portraitQuickToggles.update((cur) => ({ ...cur, [key]: value }));
  }

  togglePortraitFaceFilter(faceIndex: number | null): void {
    if (faceIndex === null) {
      this.portraitSelectedFaces.set([]);
      return;
    }
    this.portraitSelectedFaces.update((cur) =>
      cur.includes(faceIndex)
        ? cur.filter((i) => i !== faceIndex)
        : [...cur, faceIndex].sort((a, b) => a - b),
    );
  }

  zoomToDetectedFace(): void {
    const faces = this.portraitFaces();
    if (faces.length === 0) {
      this.viewer.toggleActual();
      return;
    }
    const sel = this.portraitSelectedFaces();
    const target = faces[sel[0] ?? 0] ?? faces[0];
    const cx = target.bounds.x + target.bounds.width * 0.5;
    const cy = target.bounds.y + target.bounds.height * 0.5;
    this.viewer.toggleActualAtNormalized(cx, cy);
  }

  async runQuickPortrait(): Promise<void> {
    await this.runPortraitOrchestration('quickPortrait');
  }

  async runBeautySuite(): Promise<void> {
    await this.runPortraitOrchestration('beautySuite');
  }

  async runPortraitStage(target: MaskTarget): Promise<void> {
    if (!this.writable() || this.portraitBusy()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    this.portraitBusy.set(true);
    try {
      const before = this.ops();
      const sel = this.portraitSelectedFaces();
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId,
        target,
        opsBefore: before,
        ...(sel.length > 0 ? { faceIndices: sel } : {}),
        intensity: this.portraitIntensity(),
        style: this.portraitStyle(),
      });
      const generated = resp.suggestedOps?.length
        ? resp.suggestedOps
        : resp.suggestedOp
          ? [resp.suggestedOp]
          : [];
      if (generated.length === 0) {
        this.notices.show(EDITOR_TEXTS.portraitNoneFound, 'info');
        return;
      }
      const current = this.ops();
      const { ops, firstCreatedId } = mergePortraitOpsCanonical(current, generated);
      this.applyDiscreteMutation(current, ops, firstCreatedId);
      if (target === 'faceContour') {
        this.editSubTab.set('portrait');
        this.contourSectionOpen.set(true);
      } else if (target === 'blemishes') {
        this.editSubTab.set('retouch');
        this.spotSectionOpen.set(true);
      } else if (firstCreatedId) {
        this.activeMaskId.set(firstCreatedId);
        this.editSubTab.set('masks');
        this.maskSectionOpen.set(true);
      }
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.portraitBusy.set(false);
    }
  }

  private async runPortraitOrchestration(target: 'quickPortrait' | 'beautySuite'): Promise<void> {
    if (!this.writable() || this.portraitBusy()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    this.portraitBusy.set(true);
    try {
      const before = this.ops();
      const sel = this.portraitSelectedFaces();
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId,
        target,
        opsBefore: before,
        ...(sel.length > 0 ? { faceIndices: sel } : {}),
        intensity: this.portraitIntensity(),
        style: this.portraitStyle(),
      });
      this.portraitFaces.set(resp.regions);
      let generated = resp.suggestedOps?.length
        ? [...resp.suggestedOps]
        : resp.suggestedOp
          ? [resp.suggestedOp]
          : [];
      if (target === 'quickPortrait') {
        const toggles = this.portraitQuickToggles();
        generated = generated.filter((op) => {
          if (op.op === 'spotHeal') return toggles.blemishes;
          if (op.op === 'masked') {
            const rr = op.params['retouchRole'];
            const role = op.params['role'];
            if (rr === 'skin') return toggles.skin;
            if (rr === 'underEyes') return toggles.underEyes;
            if (role === 'eyes') return toggles.eyes;
            if (role === 'teeth') return toggles.teeth;
          }
          return true;
        });
      }
      if (generated.length === 0) {
        this.notices.show(EDITOR_TEXTS.portraitNoneFound, 'info');
        return;
      }
      const current = this.ops();
      const { ops, firstCreatedId } = mergePortraitOpsCanonical(current, generated);
      this.applyDiscreteMutation(current, ops, firstCreatedId);
      this.notices.show(EDITOR_TEXTS.portraitApplied(generated.length), 'info');
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.portraitBusy.set(false);
    }
  }

  /** Creates a new development variant (`<photo>.<nn>.json`) and applies the current portrait suite onto it (`E45`). */
  async createRetouchVariant(): Promise<void> {
    if (!this.writable() || this.portraitBusy()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photo = this.viewer.photo();
    if (!scanId || !photo) return;

    this.portraitBusy.set(true);
    try {
      await this.flushSave();
      const mode = this.portraitMode();
      const styleLabel =
        mode === 'quick'
          ? EDITOR_TEXTS.portraitModeQuick
          : EDITOR_TEXTS.portraitStyleLabels[this.portraitStyle()];
      const label = EDITOR_TEXTS.portraitVariantLabel(styleLabel);
      const created = await this.photos.createVariant(photo.sourceId, photo.id, label);
      if (!created) return;

      const target: 'quickPortrait' | 'beautySuite' =
        mode === 'quick' ? 'quickPortrait' : 'beautySuite';
      const sel = this.portraitSelectedFaces();
      const baseSidecar = await this.sidecar.getSidecar(scanId, created.id);
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId: created.id,
        target,
        opsBefore: baseSidecar.ops,
        ...(sel.length > 0 ? { faceIndices: sel } : {}),
        intensity: this.portraitIntensity(),
        style: this.portraitStyle(),
      });
      this.portraitFaces.set(resp.regions);
      const generated = resp.suggestedOps?.length
        ? resp.suggestedOps
        : resp.suggestedOp
          ? [resp.suggestedOp]
          : [];
      if (generated.length > 0) {
        const { ops } = mergePortraitOpsCanonical(baseSidecar.ops, generated);
        const saved = await this.sidecar.saveSidecar(scanId, created.id, ops, label);
        this.photos.applyEditState(
          created.id,
          saved.editHash ?? null,
          activeKnownOpCount(saved.ops),
        );
        if (this.viewer.photo()?.id === created.id) {
          this.loadSeq += 1;
          this.loadedScanId = scanId;
          this.loadedPhotoId = created.id;
          this.photoId.set(created.id);
          this.ops.set(cloneOps(saved.ops));
          this.dirty.set(false);
          this.history.reset();
          this.bumpHistory();
        }
      }
      this.notices.show(EDITOR_TEXTS.portraitVariantCreated(label), 'info');
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.portraitBusy.set(false);
    }
  }

  /** Applies the current coordinate-free Smart Portrait Profile individually onto all selected photos (`A78`). */
  async applyPortraitProfileToSelection(): Promise<void> {
    if (!this.writable() || this.portraitBatchBusy()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    if (!scanId) return;
    const selected = [...this.selection.selectedIds()];
    const curId = this.viewer.photo()?.id;
    const photoIds = selected.length > 0 ? selected : curId ? [curId] : [];
    if (photoIds.length === 0) return;

    this.portraitBatchBusy.set(true);
    try {
      await this.flushSave();
      const res = await this.sidecar.applyPortraitProfile({
        scanId,
        photoIds,
        target: this.portraitMode() === 'quick' ? 'quickPortrait' : 'beautySuite',
        style: this.portraitStyle(),
        intensity: this.portraitIntensity(),
      });
      this.photos.applyItemStates(res.items);
      if (curId && res.items.some((st) => st.id === curId)) {
        const refreshed = await this.sidecar.getSidecar(scanId, curId);
        this.ops.set(cloneOps(refreshed.ops));
        this.dirty.set(false);
        this.history.reset();
        this.bumpHistory();
      }
      this.notices.show(EDITOR_TEXTS.portraitBatchDone(res.applied, res.skipped), 'info');
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.portraitBatchBusy.set(false);
    }
  }

  readonly portraitBatchTargetCount = computed(() => {
    const count = this.selection.count();
    return count > 0 ? count : this.viewer.photo() ? 1 : 0;
  });

  // ---- Color Grading section, Auto-Headshot Framing & Series Match (`A83`–`A85`) ------------

  openColorGradingSection(): void {
    if (!this.viewer.open()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.editSubTab.set('basic');
    this.colorGradingSectionOpen.set(true);
    this.colorGradingSectionFocusTick.update((n) => n + 1);
  }

  openBokehSection(): void {
    if (!this.viewer.open()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.editSubTab.set('portrait');
    this.bokehSectionOpen.set(true);
  }

  /** Runs local subject segmentation (`selfie_segmentation.onnx`, `A86`) and inserts/replaces `portraitBokeh`. */
  async separateBackground(): Promise<void> {
    if (!this.writable() || this.bokehBusy()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.photoId() ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    this.bokehBusy.set(true);
    try {
      const current = this.ops();
      const existingIdx = current.findIndex((o) => o.op === 'portraitBokeh');
      const opsBefore = existingIdx >= 0 ? current.slice(0, existingIdx) : current;
      const resp = await this.sidecar.detectPortraitMasks({
        scanId,
        photoId,
        target: 'portraitBokeh',
        opsBefore,
        intensity: this.portraitIntensity(),
      });
      const op = resp.suggestedOp;
      if (!op) {
        this.notices.show(EDITOR_TEXTS.bokehNoneFound, 'info');
        return;
      }
      const next = cloneOps(current);
      if (existingIdx >= 0) {
        next[existingIdx] = { ...op, id: next[existingIdx].id };
      } else {
        next.push({ ...op, id: nextOpId(next) });
      }
      const savedId = existingIdx >= 0 ? next[existingIdx].id : next[next.length - 1].id;
      this.applyDiscreteMutation(current, next, savedId);
      this.editSubTab.set('portrait');
      this.bokehSectionOpen.set(true);
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.bokehBusy.set(false);
    }
  }

  /** Updates numeric sliders on the active `portraitBokeh` op while preserving its matte (`A86`). */
  updatePortraitBokeh(
    patch: Partial<{
      blur: number;
      radius: number;
      bgExposure: number;
      bgSaturation: number;
      edgeFeather: number;
    }>,
  ): void {
    if (!this.writable()) return;
    const existing = this.activeBokehOp();
    if (!existing) return;
    const before = this.ops();
    const next = before.map((op) =>
      op.id === existing.id
        ? {
            ...op,
            enabled: true,
            params: { ...op.params, ...patch },
          }
        : op,
    );
    this.applyLiveOrDiscreteMutation(before, next, existing.id);
  }

  /** Removes the active `portraitBokeh` step from the action chain (`A86`). */
  removePortraitBokeh(): void {
    if (!this.writable()) return;
    const existing = this.activeBokehOp();
    if (!existing) return;
    const before = this.ops();
    const next = before.filter((op) => op.id !== existing.id);
    const nextSel = this.selectedOpId() === existing.id ? null : this.selectedOpId();
    this.applyDiscreteMutation(before, next, nextSel);
  }

  openHeadshotSection(): void {
    if (!this.viewer.open()) return;
    if (!this.active() || this.dockTab() !== 'edit') this.openEditor('edit');
    this.editSubTab.set('portrait');
    this.portraitSectionOpen.set(true);
    this.portraitSectionFocusTick.update((n) => n + 1);
  }

  setHeadshotPreset(preset: HeadshotPreset): void {
    this.headshotPreset.set(preset);
  }

  setHeadshotEyeLine(val: number): void {
    if (Number.isFinite(val)) this.headshotEyeLine.set(round2(clamp(val, 0.25, 0.5)));
  }

  setHeadshotFaceScale(val: number): void {
    if (Number.isFinite(val)) this.headshotFaceScale.set(round2(clamp(val, 0.18, 0.55)));
  }

  /** Applies Auto-Headshot Framing to the current photo in the editor (`A83`, `E53`). */
  async applyHeadshotToCurrent(): Promise<void> {
    if (!this.writable() || this.headshotBusy()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    const photoId = this.loadedPhotoId ?? this.viewer.photo()?.id ?? null;
    if (!scanId || !photoId) return;

    this.headshotBusy.set(true);
    try {
      await this.flushSave();
      const res = await this.sidecar.applyHeadshotFraming({
        scanId,
        photoIds: [photoId],
        preset: this.headshotPreset(),
        eyeLine: this.headshotEyeLine(),
        faceScale: this.headshotFaceScale(),
        straighten: this.headshotStraighten(),
        dryRun: false,
      });
      if (res.applied === 0) {
        this.notices.show(EDITOR_TEXTS.headshotNoneFound, 'info');
        return;
      }
      this.photos.applyItemStates(res.items);
      const refreshed = await this.sidecar.getSidecar(scanId, photoId);
      const before = this.ops();
      this.history.record(before, refreshed.ops);
      this.bumpHistory();
      this.ops.set(cloneOps(refreshed.ops));
      this.dirty.set(false);
      this.notices.show(EDITOR_TEXTS.headshotApplied(res.applied, res.skipped), 'info');
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.headshotBusy.set(false);
    }
  }

  /** Applies Auto-Headshot Framing individually across all selected photos (`A83`, `E53`). */
  async applyHeadshotToSelection(): Promise<void> {
    if (!this.writable() || this.headshotBusy()) return;
    const scanId = this.loadedScanId ?? this.photos.opened()?.scanId ?? null;
    if (!scanId) return;
    const selected = [...this.selection.selectedIds()];
    const curId = this.viewer.photo()?.id;
    const photoIds = selected.length > 0 ? selected : curId ? [curId] : [];
    if (photoIds.length === 0) return;

    this.headshotBusy.set(true);
    try {
      await this.flushSave();
      const res = await this.sidecar.applyHeadshotFraming({
        scanId,
        photoIds,
        preset: this.headshotPreset(),
        eyeLine: this.headshotEyeLine(),
        faceScale: this.headshotFaceScale(),
        straighten: this.headshotStraighten(),
        dryRun: false,
      });
      this.photos.applyItemStates(res.items);
      if (curId && res.items.some((st) => st.id === curId)) {
        const refreshed = await this.sidecar.getSidecar(scanId, curId);
        this.ops.set(cloneOps(refreshed.ops));
        this.dirty.set(false);
        this.history.reset();
        this.bumpHistory();
      }
      this.notices.show(EDITOR_TEXTS.headshotApplied(res.applied, res.skipped), 'info');
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.headshotBusy.set(false);
    }
  }

  setSeriesReferenceFromCurrent(): void {
    const scanId = this.photos.opened()?.scanId ?? this.loadedScanId;
    const photo = this.viewer.open() ? this.viewer.photo() : this.photos.currentPhoto();
    if (!scanId || !photo) return;
    this.seriesReference.set({ scanId, photoId: photo.id, name: photo.name });
    this.notices.show(EDITOR_TEXTS.seriesRefSaved(photo.name), 'info');
  }

  clearSeriesReference(): void {
    this.seriesReference.set(null);
  }

  async matchSeriesLookOnSelection(): Promise<void> {
    if (!this.writable() || this.seriesBusy()) return;
    const scanId = this.photos.opened()?.scanId ?? this.loadedScanId;
    const ref = this.seriesReference();
    if (!scanId || !ref || ref.scanId !== scanId) {
      this.notices.show(EDITOR_TEXTS.seriesNeedRef, 'info');
      return;
    }
    const selected = [...this.selection.selectedIds()];
    const curId = this.viewer.open() ? this.viewer.photo()?.id : this.photos.currentPhoto()?.id;
    const targetPhotoIds = selected.length > 0 ? selected : curId ? [curId] : [];
    if (targetPhotoIds.length === 0) return;

    this.seriesBusy.set(true);
    try {
      await this.flushSave();
      const res = await this.sidecar.matchSeriesLook({
        scanId,
        referencePhotoId: ref.photoId,
        targetPhotoIds,
        matchExposure: this.seriesMatchExposure(),
        matchWhiteBalance: this.seriesMatchWhiteBalance(),
        strength: this.seriesStrength(),
      });
      this.photos.applyItemStates(res.items);
      if (this.active() && curId && res.items.some((st) => st.id === curId)) {
        const refreshed = await this.sidecar.getSidecar(scanId, curId);
        this.ops.set(cloneOps(refreshed.ops));
        this.dirty.set(false);
        this.history.reset();
        this.bumpHistory();
      }
      this.notices.show(EDITOR_TEXTS.seriesMatchDone(res.applied, res.skipped), 'info');
    } catch (e) {
      this.notices.show(describeFsError(toFsError(e)), 'error');
    } finally {
      this.seriesBusy.set(false);
    }
  }

  selectOp(id: string | null): void {
    this.selectedOpId.set(id);
  }

  undo(): void {
    if (!this.writable()) return;
    const prev = this.history.undo(this.ops());
    if (!prev) return;
    this.ops.set(prev);
    this.selectedOpId.set(null);
    this.syncActiveMaskAfterHistory(prev);
    this.bumpHistory();
    this.markDirtyAndScheduleSave();
  }

  redo(): void {
    if (!this.writable()) return;
    const next = this.history.redo(this.ops());
    if (!next) return;
    this.ops.set(next);
    this.selectedOpId.set(null);
    this.syncActiveMaskAfterHistory(next);
    this.bumpHistory();
    this.markDirtyAndScheduleSave();
  }

  // ---- Persistence --------------------------------------------------------------------------

  async flushSave(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.dirty() || !this.writable()) return;
    const scanId = this.loadedScanId;
    const photoId = this.loadedPhotoId;
    if (!scanId || !photoId) return;

    const opsSnapshot = cloneOps(this.ops());
    this.dirty.set(false);
    this.saving.set(true);
    this.saveError.set(null);
    try {
      const saved = await this.sidecar.saveSidecar(scanId, photoId, opsSnapshot);
      const count = activeKnownOpCount(saved.ops);
      this.photos.applyEditState(photoId, saved.editHash ?? null, count);
    } catch (e) {
      const msg = describeFsError(toFsError(e));
      this.saveError.set(msg);
      this.notices.show(msg, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  private async loadPhoto(scanId: string, photoId: string): Promise<void> {
    this.loadedScanId = scanId;
    this.loadedPhotoId = photoId;
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.saveError.set(null);
    try {
      const sidecar = await this.sidecar.getSidecar(scanId, photoId);
      if (seq !== this.loadSeq) return;
      this.ops.set(cloneOps(sidecar.ops));
      this.dirty.set(false);
      this.history.reset();
      this.bumpHistory();
    } catch (e) {
      if (seq !== this.loadSeq) return;
      const msg = describeFsError(toFsError(e));
      this.saveError.set(msg);
      this.ops.set([]);
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  private applyDiscreteMutation(
    before: readonly EditOp[],
    after: EditOp[],
    selectedId: string | null,
  ): void {
    if (opsEqual(before, after)) return;
    this.history.record(before, after);
    this.bumpHistory();
    this.ops.set(after);
    this.selectedOpId.set(selectedId);
    this.markDirtyAndScheduleSave();
  }

  private applyLiveOrDiscreteMutation(
    before: readonly EditOp[],
    after: EditOp[],
    selectedId: string | null,
  ): void {
    if (opsEqual(before, after)) return;
    if (!this.history.inGesture) {
      this.history.record(before, after);
      this.bumpHistory();
    }
    this.ops.set(after);
    this.selectedOpId.set(selectedId);
    this.markDirtyAndScheduleSave();
  }

  private resetMaskUiState(): void {
    this.activeMaskId.set(null);
    this.maskTool.set('none');
    this.teethSeedTargetMaskId.set(null);
    this.eyesSeedTargetMaskId.set(null);
    this.maskOverlayVisible.set(false);
    this.maskDetecting.set(false);
    this.hoveredShapeId.set(null);
    this.spotHealMode.set(false);
    this.selectedSpotId.set(null);
    this.spotDetecting.set(false);
    this.lineHealMode.set(false);
    this.selectedLineStrokeId.set(null);
  }

  private syncActiveMaskAfterHistory(ops: readonly EditOp[]): void {
    const cur = this.activeMaskId();
    if (cur && !ops.some((o) => o.id === cur && o.op === 'masked')) {
      this.activeMaskId.set(null);
      this.exitMaskTool();
    }
    const selSpot = this.selectedSpotId();
    if (
      selSpot &&
      !ops.some((o) => o.op === 'spotHeal' && readSpots(o).some((s) => s.id === selSpot))
    ) {
      this.selectedSpotId.set(null);
    }
    const selLine = this.selectedLineStrokeId();
    if (
      selLine &&
      !ops.some((o) => o.op === 'lineHeal' && readLineStrokes(o).some((s) => s.id === selLine))
    ) {
      this.selectedLineStrokeId.set(null);
    }
  }

  private markDirtyAndScheduleSave(): void {
    this.dirty.set(true);
    this.saveError.set(null);
    if (!this.history.inGesture) {
      this.scheduleSave();
    }
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  private findLastCropOp(): EditOp | undefined {
    const selected = this.selectedOpId();
    const ops = this.ops();
    if (selected) {
      const sel = ops.find((o) => o.id === selected && o.op === 'crop');
      if (sel) return sel;
    }
    for (let i = ops.length - 1; i >= 0; i--) {
      if (ops[i].op === 'crop' && ops[i].enabled) return ops[i];
    }
    return undefined;
  }

  private bumpHistory(): void {
    this.historyTick.update((n) => n + 1);
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
