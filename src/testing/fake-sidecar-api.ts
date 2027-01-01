import { Injectable } from '@angular/core';
import { StreamOptions } from '../app/core/backend/call';
import { FsError } from '../app/core/errors/fs-error';
import { PhotoEntry } from '../app/core/photos/photos.models';
import { SidecarApi } from '../app/core/sidecar/sidecar-api';
import {
  AnalyzeQualityRequest,
  AnalyzeQualityResponse,
  applyTagsPatch,
  BatchOpMode,
  CreatedVariant,
  DetectMasksRequest,
  DetectMasksResponse,
  EditOp,
  EditOpTemplate,
  EditPreset,
  EMPTY_TAGS,
  emptyItemState,
  ExportEvent,
  ExportProfile,
  ExportRequest,
  ExportStarted,
  HeadshotFramingItem,
  HeadshotFramingRequest,
  HeadshotFramingResult,
  ItemState,
  PhotoQualityReport,
  PhotoSidecar,
  PhotoTagsPatch,
  PortraitProfileBatchResult,
  PortraitProfileRequest,
  ProofingGalleryPicks,
  SaveExportProfileRequest,
  SeriesMatchRequest,
  SeriesMatchResult,
} from '../app/core/sidecar/sidecar.models';
import { isKnownOp } from '../app/features/editor/action-chain.logic';
import { photo, variantPhoto } from './fixtures';

export interface SetTagsCall {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly patch: PhotoTagsPatch;
}

export interface CreateVariantCall {
  readonly scanId: string;
  readonly sourcePhotoId: string;
  readonly fromPhotoId: string | null;
  readonly label: string | null;
}

export interface RenameVariantCall {
  readonly scanId: string;
  readonly photoId: string;
  readonly label: string | null;
}

export interface DeleteVariantCall {
  readonly scanId: string;
  readonly photoId: string;
}

export interface GetSidecarCall {
  readonly scanId: string;
  readonly photoId: string;
}

export interface SaveSidecarCall {
  readonly scanId: string;
  readonly photoId: string;
  readonly ops: readonly EditOp[];
  readonly label?: string | null;
}

export interface BatchApplyOpsCall {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly ops: readonly EditOpTemplate[];
  readonly mode: BatchOpMode;
}

export interface ExportRun {
  readonly request: ExportRequest;
  readonly signal?: AbortSignal;
  emit(event: ExportEvent): void;
  lose(): void;
}

const READ_ONLY_ERROR: FsError = { code: 'read_only', message: 'read-only' };

/** Deterministic 12-hex-char edit hash over active (`enabled`) ops in exact order. */
export function fakeEditHash(ops: readonly EditOp[]): string | null {
  const active = ops.filter((op) => op.enabled);
  if (active.length === 0) return null;
  const payload = JSON.stringify(
    active.map(({ op, params }) => ({ op, params: canonical(params) })),
  );
  const h1 = fnv1a32(payload, 0x811c9dc5);
  const h2 = fnv1a32(payload, 0x9e3779b9);
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`.slice(0, 12);
}

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

function cloneOp(op: EditOp): EditOp {
  return structuredClone(op);
}

/** Test double of `SidecarApi` (never import in app code): tag, variant & edit states in memory. */
@Injectable()
export class FakeSidecarApi extends SidecarApi {
  readonly calls: SetTagsCall[] = [];
  readonly createCalls: CreateVariantCall[] = [];
  readonly renameCalls: RenameVariantCall[] = [];
  readonly deleteCalls: DeleteVariantCall[] = [];
  readonly getSidecarCalls: GetSidecarCall[] = [];
  readonly saveSidecarCalls: SaveSidecarCall[] = [];
  readonly detectMaskCalls: DetectMasksRequest[] = [];
  readonly analyzeQualityCalls: AnalyzeQualityRequest[] = [];
  readonly portraitProfileCalls: PortraitProfileRequest[] = [];
  readonly headshotFramingCalls: HeadshotFramingRequest[] = [];
  readonly seriesMatchCalls: SeriesMatchRequest[] = [];
  readonly batchApplyCalls: BatchApplyOpsCall[] = [];
  readonly exportRuns: ExportRun[] = [];
  readonly presets: EditPreset[] = [];
  readonly exportProfiles: ExportProfile[] = [
    {
      slug: 'web-social',
      name: 'Web / Social',
      builtin: true,
      format: 'jpeg',
      quality: 88,
      maxSide: 2048,
      colorSpace: 'srgb',
      keepExif: false,
      outputSharpen: 30,
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      slug: 'print-original',
      name: 'Print (16-Bit TIFF)',
      builtin: true,
      format: 'tiff',
      quality: 100,
      bitDepth: 16,
      maxSide: null,
      colorSpace: 'original',
      keepExif: true,
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      slug: 'client-preview',
      name: 'Client Preview',
      builtin: true,
      format: 'jpeg',
      quality: 82,
      maxSide: 1600,
      colorSpace: 'srgb',
      keepExif: false,
      outputSharpen: 20,
      watermark: { text: 'PREVIEW', position: 'bottomRight', opacity: 60, scale: 1 },
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ];
  readonly proofingPicks: ProofingGalleryPicks[] = [];
  readonly states = new Map<string, ItemState>();
  readonly sidecars = new Map<string, PhotoSidecar>();
  /** Optional per-photo portrait quality reports for deterministic M1 tests. */
  readonly qualityByPhoto = new Map<string, PhotoQualityReport>();
  /** Optional base entries to clone when creating variants in tests. */
  readonly entries = new Map<string, PhotoEntry>();
  private readonly nextVariant = new Map<string, number>();
  private batchOpCounter = 0;

  /** Simulates `PC_WRITABLE=false`: rejects mutating sidecar writes while still allowing `getSidecar`. */
  readOnly = false;
  failSetTags: FsError | null = null;
  failCreateVariant: FsError | null = null;
  failRenameVariant: FsError | null = null;
  failDeleteVariant: FsError | null = null;
  failGetSidecar: FsError | null = null;
  failSaveSidecar: FsError | null = null;
  failDetectMasks: FsError | null = null;
  failAnalyzeQuality: FsError | null = null;
  failPortraitProfile: FsError | null = null;
  failHeadshotFraming: FsError | null = null;
  failSeriesMatch: FsError | null = null;
  failBatchApply: FsError | null = null;
  failSavePreset: FsError | null = null;
  failDeletePreset: FsError | null = null;
  failSaveExportProfile: FsError | null = null;
  failDeleteExportProfile: FsError | null = null;
  failExport: FsError | null = null;
  pickedExportFolder: string | null = '/exports';
  /** When set, `exportPhotos` resolves and lets the test drive events via `exportRuns.at(-1)`. */
  manualExport = false;

  /** Optional custom responder (e.g. deferred promise to test optimistic updates and rollback). */
  responder:
    | ((scanId: string, photoIds: readonly string[], patch: PhotoTagsPatch) => Promise<ItemState[]>)
    | null = null;

  /** Optional custom responder for `detectPortraitMasks`. */
  detectResponder: ((request: DetectMasksRequest) => Promise<DetectMasksResponse>) | null = null;

  /** Optional custom responder for `analyzePortraitQuality`. */
  qualityResponder: ((request: AnalyzeQualityRequest) => Promise<AnalyzeQualityResponse>) | null =
    null;

  /** Seeds known photos so `createVariant` clones their metadata and picks the next variant number. */
  seed(photos: readonly PhotoEntry[]): void {
    for (const p of photos) {
      this.entries.set(p.id, p);
      if (p.variant !== null) {
        const n = Number(p.variant);
        if (Number.isFinite(n)) {
          this.nextVariant.set(p.sourceId, Math.max(this.nextVariant.get(p.sourceId) ?? 0, n));
        }
      }
    }
  }

  setTags(
    scanId: string,
    photoIds: readonly string[],
    patch: PhotoTagsPatch,
  ): Promise<ItemState[]> {
    this.calls.push({ scanId, photoIds: [...photoIds], patch: { ...patch } });
    if (this.responder) return this.responder(scanId, photoIds, patch);
    if (this.failSetTags) return Promise.reject(this.failSetTags);
    if (this.readOnly) return Promise.reject(READ_ONLY_ERROR);
    const now = new Date().toISOString();
    const out = photoIds.map((id) => {
      const current = this.currentState(id);
      const tags = { ...applyTagsPatch(current.tags, patch), updatedAt: now };
      const next: ItemState = { ...current, tags };
      this.states.set(id, next);
      const stored = this.sidecars.get(id);
      if (stored) this.sidecars.set(id, { ...stored, tags });
      return next;
    });
    return Promise.resolve(out);
  }

  createVariant(
    scanId: string,
    sourcePhotoId: string,
    fromPhotoId: string | null = null,
    label: string | null = null,
  ): Promise<CreatedVariant> {
    this.createCalls.push({ scanId, sourcePhotoId, fromPhotoId, label });
    if (this.failCreateVariant) return Promise.reject(this.failCreateVariant);
    if (this.readOnly) return Promise.reject(READ_ONLY_ERROR);
    const n = (this.nextVariant.get(sourcePhotoId) ?? 0) + 1;
    this.nextVariant.set(sourcePhotoId, n);
    const variant = String(n).padStart(2, '0');
    const base =
      this.entries.get(sourcePhotoId) ??
      photo(sourcePhotoId.replace(/^id-/, '') || 'photo.jpg', {
        id: sourcePhotoId,
        sourceId: sourcePhotoId,
      });
    const cleanLabel = label?.trim() ? label.trim() : undefined;
    const copiedSidecar = fromPhotoId ? this.sidecars.get(fromPhotoId) : undefined;
    const copiedOps = copiedSidecar ? copiedSidecar.ops.map(cloneOp) : [];
    const copiedEditHash = fakeEditHash(copiedOps);
    const copiedOpCount = copiedOps.filter((op) => op.enabled).length;
    const entry = variantPhoto(base, variant, {
      ...(cleanLabel !== undefined ? { variantLabel: cleanLabel } : {}),
      ...(copiedEditHash !== null ? { editHash: copiedEditHash } : {}),
    });
    const copiedTags = fromPhotoId
      ? (this.states.get(fromPhotoId)?.tags ?? copiedSidecar?.tags ?? EMPTY_TAGS)
      : EMPTY_TAGS;
    const state: ItemState = {
      id: entry.id,
      tags: copiedTags,
      opCount: copiedOpCount,
      ...(copiedEditHash !== null ? { editHash: copiedEditHash } : {}),
      ...(cleanLabel !== undefined ? { variantLabel: cleanLabel } : {}),
    };
    this.entries.set(entry.id, entry);
    this.states.set(entry.id, state);
    this.sidecars.set(entry.id, {
      source: base.name,
      variant,
      label: cleanLabel ?? null,
      tags: copiedTags,
      ops: copiedOps,
      editHash: copiedEditHash,
      updatedAt: new Date().toISOString(),
    });
    return Promise.resolve({ entry, state });
  }

  renameVariant(scanId: string, photoId: string, label: string | null): Promise<ItemState> {
    this.renameCalls.push({ scanId, photoId, label });
    if (this.failRenameVariant) return Promise.reject(this.failRenameVariant);
    if (this.readOnly) return Promise.reject(READ_ONLY_ERROR);
    const current = this.currentState(photoId);
    const cleanLabel = label?.trim() ? label.trim() : undefined;
    const next: ItemState = {
      id: current.id,
      tags: current.tags,
      opCount: current.opCount,
      ...(current.editHash !== undefined ? { editHash: current.editHash } : {}),
      ...(cleanLabel !== undefined ? { variantLabel: cleanLabel } : {}),
    };
    this.states.set(photoId, next);
    const stored = this.sidecars.get(photoId);
    if (stored) this.sidecars.set(photoId, { ...stored, label: cleanLabel ?? null });
    return Promise.resolve(next);
  }

  deleteVariant(scanId: string, photoId: string): Promise<void> {
    this.deleteCalls.push({ scanId, photoId });
    if (this.failDeleteVariant) return Promise.reject(this.failDeleteVariant);
    if (this.readOnly) return Promise.reject(READ_ONLY_ERROR);
    this.states.delete(photoId);
    this.sidecars.delete(photoId);
    this.entries.delete(photoId);
    return Promise.resolve();
  }

  getSidecar(scanId: string, photoId: string): Promise<PhotoSidecar> {
    this.getSidecarCalls.push({ scanId, photoId });
    if (this.failGetSidecar) return Promise.reject(this.failGetSidecar);
    const stored = this.sidecars.get(photoId);
    const state = this.states.get(photoId);
    const entry = this.entries.get(photoId);
    const ops = stored ? stored.ops.map(cloneOp) : [];
    const editHash = stored
      ? stored.editHash
      : (state?.editHash ?? entry?.editHash ?? fakeEditHash(ops));
    const label = state
      ? (state.variantLabel ?? null)
      : (stored?.label ?? entry?.variantLabel ?? null);
    return Promise.resolve({
      source: stored?.source ?? entry?.name ?? photoId,
      variant: stored?.variant ?? entry?.variant ?? null,
      label,
      tags: state?.tags ?? stored?.tags ?? EMPTY_TAGS,
      ops,
      editHash: editHash ?? null,
      updatedAt: stored?.updatedAt ?? null,
    });
  }

  saveSidecar(
    scanId: string,
    photoId: string,
    ops: readonly EditOp[],
    label?: string | null,
  ): Promise<PhotoSidecar> {
    const clonedOps = ops.map(cloneOp);
    this.saveSidecarCalls.push({
      scanId,
      photoId,
      ops: clonedOps.map(cloneOp),
      ...(label !== undefined ? { label } : {}),
    });
    if (this.failSaveSidecar) return Promise.reject(this.failSaveSidecar);
    if (this.readOnly) return Promise.reject(READ_ONLY_ERROR);

    const stored = this.sidecars.get(photoId);
    const state = this.states.get(photoId);
    const entry = this.entries.get(photoId);
    const source = stored?.source ?? entry?.name ?? photoId;
    const variant = stored?.variant ?? entry?.variant ?? null;
    const nextLabel =
      label === undefined
        ? state
          ? (state.variantLabel ?? null)
          : (stored?.label ?? entry?.variantLabel ?? null)
        : label?.trim()
          ? label.trim()
          : null;
    const tags = state?.tags ?? stored?.tags ?? EMPTY_TAGS;
    const editHash = fakeEditHash(clonedOps);
    const opCount = clonedOps.filter((op) => op.enabled).length;
    const emptyBase = clonedOps.length === 0 && variant === null;
    const updatedAt = emptyBase ? null : new Date().toISOString();

    const sidecar: PhotoSidecar = {
      source,
      variant,
      label: nextLabel,
      tags,
      ops: clonedOps,
      editHash,
      updatedAt,
    };
    if (emptyBase) this.sidecars.delete(photoId);
    else this.sidecars.set(photoId, sidecar);

    const nextState: ItemState = {
      id: photoId,
      tags,
      opCount,
      ...(editHash !== null ? { editHash } : {}),
      ...(nextLabel !== null ? { variantLabel: nextLabel } : {}),
    };
    this.states.set(photoId, nextState);
    return Promise.resolve({ ...sidecar, ops: clonedOps.map(cloneOp) });
  }

  detectPortraitMasks(request: DetectMasksRequest): Promise<DetectMasksResponse> {
    const cloned = structuredClone(request);
    this.detectMaskCalls.push(cloned);
    if (this.detectResponder) return this.detectResponder(cloned);
    if (this.failDetectMasks) return Promise.reject(this.failDetectMasks);
    const seeds = request.seeds && request.seeds.length > 0 ? request.seeds : [{ x: 0.5, y: 0.5 }];
    const method = request.seeds && request.seeds.length > 0 ? 'seed' : 'autoFace';

    if (request.target === 'portraitBokeh') {
      const w = 16;
      const h = 16;
      const bytes = new Uint8Array(w * h);
      for (let y = 4; y < 12; y++) {
        for (let x = 4; x < 12; x++) {
          bytes[y * w + x] = 255;
        }
      }
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      const alpha = btoa(bin);
      const suggestedOp: EditOp = {
        id: 'op_bokeh_1',
        op: 'portraitBokeh',
        enabled: true,
        label: 'Portrait Bokeh',
        params: {
          blur: 40,
          radius: 3.0,
          bgExposure: -0.35,
          bgSaturation: -15,
          edgeFeather: 0.35,
          matte: { w, h, alpha },
        },
      };
      return Promise.resolve({
        method,
        regions: [
          {
            id: 'subject_1',
            label: 'Subject',
            confidence: 0.92,
            bounds: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
            shape: { kind: 'grid', w, h, alpha },
            range: {},
            floorB: 0,
          },
        ],
        suggestedOp,
        suggestedOps: [suggestedOp],
      });
    }

    if (request.target === 'subject' || request.target === 'background') {
      const isBg = request.target === 'background';
      const shape = {
        id: isBg ? 'background_1' : 'subject_1',
        enabled: true,
        mode: 'add',
        strength: 1,
        kind: 'polygon',
        points: [
          [0.25, 0.2],
          [0.75, 0.2],
          [0.75, 0.85],
          [0.25, 0.85],
        ],
        feather: 0.015,
      };
      const suggestedOp: EditOp = {
        id: isBg ? 'op_background_1' : 'op_subject_1',
        op: 'masked',
        enabled: true,
        label: isBg ? 'Background' : 'Subject',
        params: {
          role: 'custom',
          retouchRole: isBg ? 'background' : 'subject',
          opacity: 100,
          invert: isBg,
          mask: { shapes: [shape] },
          ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: isBg ? -0.4 : 0.25 } }],
        },
      };
      return Promise.resolve({
        method,
        regions: [
          {
            id: shape.id,
            label: isBg ? 'Background' : 'Subject',
            confidence: 0.92,
            bounds: { x: 0.25, y: 0.2, width: 0.5, height: 0.65 },
            shape,
            range: {},
            floorB: 0,
          },
        ],
        suggestedOp,
        suggestedOps: [suggestedOp],
      });
    }

    if (request.target === 'blemishes') {
      const regions = seeds.map((s, idx) => {
        const radius = 0.015;
        const sx = s.x > 0.5 ? Math.max(0.05, s.x - 0.04) : Math.min(0.95, s.x + 0.04);
        const sy = s.y;
        return {
          id: `blemish_${idx + 1}`,
          label: idx === 0 ? 'Spot' : `Spot ${idx + 1}`,
          confidence: 0.9,
          bounds: {
            x: Math.max(0, s.x - radius),
            y: Math.max(0, s.y - radius),
            width: radius * 2,
            height: radius * 2,
          },
          shape: {
            id: `sp_${idx + 1}`,
            enabled: true,
            mode: 'heal',
            target: [s.x, s.y],
            source: [sx, sy],
            radius,
            feather: 0.35,
            opacity: 100,
          },
          range: {},
          floorB: 0,
        };
      });
      const suggestedOp: EditOp = {
        id: 'op_spot_heal_1',
        op: 'spotHeal',
        enabled: true,
        label: 'Spot heal',
        params: {
          spots: regions.map((r) => r.shape),
        },
      };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'skin' || request.target === 'underEyes') {
      const isUnderEyes = request.target === 'underEyes';
      const regions = seeds.map((s, idx) => {
        const rx = isUnderEyes ? 0.042 : 0.14;
        const ry = isUnderEyes ? 0.016 : 0.18;
        const shape = {
          id: `sh_${isUnderEyes ? 'ue' : 'skin'}_${idx + 1}`,
          kind: 'radial',
          mode: 'add',
          enabled: true,
          strength: 1,
          cx: s.x,
          cy: s.y,
          rx,
          ry,
          angle: 0,
          feather: isUnderEyes ? 0.65 : 0.45,
        };
        const range = {
          l: { min: 0.16, max: 0.92, feather: 0.08 },
          a: { min: -0.02, max: 0.18, feather: 0.035 },
          b: { min: -0.02, max: 0.2, feather: 0.04 },
        };
        return {
          id: `${isUnderEyes ? 'under_eye' : 'skin'}_${idx + 1}`,
          label:
            idx === 0
              ? isUnderEyes
                ? 'Under-eye'
                : 'Skin'
              : `${isUnderEyes ? 'Under-eye' : 'Skin'} ${idx + 1}`,
          confidence: 0.86,
          bounds: {
            x: Math.max(0, s.x - rx),
            y: Math.max(0, s.y - ry),
            width: rx * 2,
            height: ry * 2,
          },
          shape,
          range,
          floorB: isUnderEyes ? 0.02 : 0,
        };
      });
      const suggestedOp: EditOp = isUnderEyes
        ? {
            id: 'op_under_eyes_1',
            op: 'masked',
            enabled: true,
            label: 'Under-eye reduction',
            params: {
              role: 'custom',
              retouchRole: 'underEyes',
              opacity: 100,
              invert: false,
              mask: { shapes: regions.map((r) => r.shape), range: regions[0].range },
              ops: [
                {
                  id: 'sub_1',
                  op: 'skinSmooth',
                  enabled: true,
                  params: {
                    smoothness: 24,
                    texturePreserve: 75,
                    colorEvenness: 35,
                    shineReduce: 0,
                    radius: 1.3,
                    edgeProtect: 60,
                  },
                },
                { id: 'sub_2', op: 'shadows', enabled: true, params: { value: 22 } },
                {
                  id: 'sub_3',
                  op: 'neutralize',
                  enabled: true,
                  params: {
                    yellowReduce: 0,
                    redReduce: 15,
                    floorB: 0.02,
                    warmthPreserve: 60,
                    lift: 18,
                  },
                },
              ],
            },
          }
        : {
            id: 'op_skin_1',
            op: 'masked',
            enabled: true,
            label: 'Skin smoothing',
            params: {
              role: 'custom',
              retouchRole: 'skin',
              opacity: 100,
              invert: false,
              mask: { shapes: regions.map((r) => r.shape), range: regions[0].range },
              ops: [
                {
                  id: 'sub_1',
                  op: 'skinSmooth',
                  enabled: true,
                  params: {
                    smoothness: 32,
                    texturePreserve: 72,
                    colorEvenness: 25,
                    shineReduce: 18,
                    radius: 1.5,
                    edgeProtect: 65,
                  },
                },
              ],
            },
          };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'wrinkles') {
      const range = {
        l: { min: 0.16, max: 0.92, feather: 0.08 },
        a: { min: -0.02, max: 0.18, feather: 0.035 },
        b: { min: -0.02, max: 0.2, feather: 0.04 },
      };
      const mkPoly = (id: string, label: string, cx: number, cy: number, rx = 0.06, ry = 0.03) => ({
        id,
        label,
        confidence: 0.88,
        bounds: { x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2 },
        shape: {
          id,
          kind: 'polygon',
          mode: 'add',
          enabled: true,
          strength: 1,
          feather: 0.008,
          points: [
            [cx - rx, cy - ry],
            [cx + rx, cy - ry],
            [cx + rx, cy + ry],
            [cx - rx, cy + ry],
          ],
        },
        range,
        floorB: 0,
      });
      const regions = [
        mkPoly('sh_wr_forehead_1', 'Forehead (1)', 0.5, 0.24, 0.14, 0.04),
        mkPoly('sh_wr_frown_1', 'Frown (1)', 0.5, 0.34, 0.04, 0.03),
        mkPoly('sh_wr_crows_r_1', "Crow's feet R (1)", 0.33, 0.4, 0.04, 0.03),
        mkPoly('sh_wr_crows_l_1', "Crow's feet L (1)", 0.67, 0.4, 0.04, 0.03),
        mkPoly('sh_wr_nasolabial_r_1', 'Nasolabial R (1)', 0.4, 0.56, 0.04, 0.05),
        mkPoly('sh_wr_nasolabial_l_1', 'Nasolabial L (1)', 0.6, 0.56, 0.04, 0.05),
        mkPoly('sh_wr_marionette_r_1', 'Marionette R (1)', 0.41, 0.68, 0.03, 0.04),
        mkPoly('sh_wr_marionette_l_1', 'Marionette L (1)', 0.59, 0.68, 0.03, 0.04),
      ];
      const suggestedOp: EditOp = {
        id: 'op_wrinkles_1',
        op: 'masked',
        enabled: true,
        label: 'Wrinkles',
        params: {
          role: 'custom',
          retouchRole: 'wrinkles',
          opacity: 85,
          invert: false,
          mask: { shapes: regions.map((r) => r.shape), range },
          ops: [
            {
              id: 'sub_1',
              op: 'wrinkleReduce',
              enabled: true,
              params: {
                strength: 38,
                radius: 1.8,
                depthProtect: 65,
                texturePreserve: 75,
                colorEven: 25,
              },
            },
          ],
        },
      };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'faceContour') {
      const mkFace = (idx: number, cx: number, cy: number) => {
        const id = `face_${idx + 1}`;
        const anchors = {
          foreheadTop: [cx, cy - 0.16],
          chinTip: [cx, cy + 0.18],
          jawLeft: [cx + 0.1, cy + 0.09],
          jawRight: [cx - 0.1, cy + 0.09],
          cheekLeft: [cx + 0.12, cy + 0.01],
          cheekRight: [cx - 0.12, cy + 0.01],
          eyeLeft: [cx + 0.06, cy - 0.05],
          eyeRight: [cx - 0.06, cy - 0.05],
          eyeLeftOuter: [cx + 0.1, cy - 0.05],
          eyeRightOuter: [cx - 0.1, cy - 0.05],
          noseBridge: [cx, cy - 0.02],
          noseTip: [cx, cy + 0.04],
          noseLeft: [cx + 0.03, cy + 0.04],
          noseRight: [cx - 0.03, cy + 0.04],
          mouthLeft: [cx + 0.05, cy + 0.09],
          mouthRight: [cx - 0.05, cy + 0.09],
          faceWidth: 0.24,
          rollRad: 0,
        };
        return {
          id,
          label: `Face ${idx + 1}`,
          confidence: 0.94,
          bounds: {
            x: Math.max(0, cx - 0.14),
            y: Math.max(0, cy - 0.18),
            width: 0.28,
            height: 0.36,
          },
          shape: { id, enabled: true, anchors, sliders: {} },
          range: {},
          floorB: 0,
        };
      };
      const regions =
        request.seeds && request.seeds.length > 0
          ? request.seeds.map((s, i) => mkFace(i, s.x, s.y))
          : [mkFace(0, 0.35, 0.45), mkFace(1, 0.68, 0.48)];
      const suggestedOp: EditOp = {
        id: 'op_face_contour_1',
        op: 'faceContour',
        enabled: true,
        label: 'Face contours',
        params: { faces: regions.map((r) => r.shape) },
      };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'lips') {
      const regions = seeds.map((s, idx) => ({
        id: `lips_${idx + 1}`,
        label: `Lips ${idx + 1}`,
        confidence: 0.88,
        bounds: {
          x: Math.max(0, s.x - 0.05),
          y: Math.max(0, s.y - 0.025),
          width: 0.1,
          height: 0.05,
        },
        shape: {
          id: `sh_lips_${idx + 1}`,
          kind: 'radial',
          mode: 'add',
          enabled: true,
          strength: 1,
          cx: s.x,
          cy: s.y,
          rx: 0.05,
          ry: 0.025,
          angle: 0,
          feather: 0.45,
        },
        range: {},
        floorB: 0,
      }));
      const suggestedOp: EditOp = {
        id: 'op_lips_1',
        op: 'masked',
        enabled: true,
        label: 'Lip care',
        params: {
          role: 'custom',
          retouchRole: 'lips',
          opacity: 80,
          invert: false,
          mask: { shapes: regions.map((r) => r.shape) },
          ops: [
            { id: 'sub_1', op: 'vibrance', enabled: true, params: { value: 14 } },
            { id: 'sub_2', op: 'contrast', enabled: true, params: { value: 8 } },
          ],
        },
      };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'dodgeBurn') {
      const s = seeds[0];
      const dodgeShape = {
        id: 'sh_dodge_1',
        kind: 'radial',
        mode: 'add',
        enabled: true,
        strength: 1,
        cx: s.x,
        cy: s.y,
        rx: 0.08,
        ry: 0.12,
        angle: 0,
        feather: 0.78,
      };
      const burnShape = {
        id: 'sh_burn_1',
        kind: 'radial',
        mode: 'add',
        enabled: true,
        strength: 1,
        cx: Math.min(1, s.x + 0.1),
        cy: s.y,
        rx: 0.07,
        ry: 0.1,
        angle: 0,
        feather: 0.78,
      };
      const dodgeOp: EditOp = {
        id: 'op_dodge_1',
        op: 'masked',
        enabled: true,
        label: '3D Dodge (Highlights)',
        params: {
          role: 'custom',
          retouchRole: 'dodge',
          opacity: 75,
          invert: false,
          mask: { shapes: [dodgeShape] },
          ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: 0.18 } }],
        },
      };
      const burnOp: EditOp = {
        id: 'op_burn_1',
        op: 'masked',
        enabled: true,
        label: '3D Burn (Contour)',
        params: {
          role: 'custom',
          retouchRole: 'burn',
          opacity: 75,
          invert: false,
          mask: { shapes: [burnShape] },
          ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: -0.18 } }],
        },
      };
      return Promise.resolve({
        method,
        regions: [
          {
            id: 'dodge_burn_1',
            label: '3D Dodge & Burn 1',
            confidence: 0.9,
            bounds: { x: 0.35, y: 0.3, width: 0.3, height: 0.4 },
            shape: dodgeShape,
            range: {},
            floorB: 0,
          },
        ],
        suggestedOp: dodgeOp,
        suggestedOps: [dodgeOp, burnOp],
      });
    }

    if (request.target === 'quickPortrait' || request.target === 'beautySuite') {
      const intensity = request.intensity ?? 60;
      const scale = Math.round((intensity / 60) * 100) / 100;
      const regions = [
        {
          id: 'face_1',
          label: 'Face 1',
          confidence: 0.95,
          bounds: { x: 0.22, y: 0.24, width: 0.24, height: 0.36 },
          shape: {
            id: 'sh_face_1',
            kind: 'radial',
            cx: 0.34,
            cy: 0.42,
            rx: 0.12,
            ry: 0.18,
            feather: 0.5,
          },
          range: {},
          floorB: 0,
        },
        {
          id: 'face_2',
          label: 'Face 2',
          confidence: 0.92,
          bounds: { x: 0.56, y: 0.26, width: 0.24, height: 0.36 },
          shape: {
            id: 'sh_face_2',
            kind: 'radial',
            cx: 0.68,
            cy: 0.44,
            rx: 0.12,
            ry: 0.18,
            feather: 0.5,
          },
          range: {},
          floorB: 0,
        },
      ];
      const skinOp: EditOp = {
        id: 'op_skin_1',
        op: 'masked',
        enabled: true,
        label: 'Skin smoothing',
        params: {
          role: 'custom',
          retouchRole: 'skin',
          opacity: 100,
          invert: false,
          mask: { shapes: [regions[0].shape] },
          ops: [
            {
              id: 'sub_1',
              op: 'skinSmooth',
              enabled: true,
              params: {
                smoothness: Math.min(100, Math.round(32 * scale)),
                texturePreserve: 72,
                colorEvenness: Math.min(100, Math.round(25 * scale)),
                shineReduce: Math.min(100, Math.round(18 * scale)),
                radius: 1.5,
                edgeProtect: 65,
              },
            },
          ],
        },
      };
      const ueOp: EditOp = {
        id: 'op_under_eyes_1',
        op: 'masked',
        enabled: true,
        label: 'Under-eye reduction',
        params: {
          role: 'custom',
          retouchRole: 'underEyes',
          opacity: 100,
          invert: false,
          mask: { shapes: [regions[0].shape] },
          ops: [
            {
              id: 'sub_1',
              op: 'shadows',
              enabled: true,
              params: { value: Math.min(60, Math.round(22 * scale)) },
            },
          ],
        },
      };
      const eyesOp: EditOp = {
        id: 'op_eyes_1',
        op: 'masked',
        enabled: true,
        label: 'Eye brightening',
        params: {
          role: 'eyes',
          opacity: 100,
          invert: false,
          mask: { shapes: [regions[0].shape] },
          ops: [
            {
              id: 'sub_1',
              op: 'neutralize',
              enabled: true,
              params: {
                yellowReduce: Math.min(100, Math.round(20 * scale)),
                redReduce: Math.min(100, Math.round(35 * scale)),
                floorB: 0.025,
                warmthPreserve: 45,
                lift: Math.min(100, Math.round(15 * scale)),
              },
            },
          ],
        },
      };
      const teethOp: EditOp = {
        id: 'op_teeth_1',
        op: 'masked',
        enabled: true,
        label: 'Teeth whitening',
        params: {
          role: 'teeth',
          opacity: 100,
          invert: false,
          mask: { shapes: [regions[0].shape] },
          ops: [
            {
              id: 'sub_1',
              op: 'exposure',
              enabled: true,
              params: { ev: Math.round(0.29 * scale * 100) / 100 },
            },
            {
              id: 'sub_2',
              op: 'neutralize',
              enabled: true,
              params: {
                yellowReduce: Math.min(100, Math.round(65 * scale)),
                redReduce: Math.min(100, Math.round(20 * scale)),
                floorB: 0.02,
                warmthPreserve: 20,
                lift: Math.min(100, Math.round(45 * scale)),
              },
            },
          ],
        },
      };
      const spotOp: EditOp = {
        id: 'op_spot_heal_1',
        op: 'spotHeal',
        enabled: true,
        label: 'Spot heal',
        params: {
          spots: [
            {
              id: 'sp_1',
              enabled: true,
              mode: 'heal',
              target: [0.35, 0.4],
              source: [0.31, 0.4],
              radius: 0.015,
              feather: 0.35,
              opacity: 100,
            },
          ],
        },
      };
      const ops: EditOp[] = [spotOp, skinOp, ueOp, eyesOp, teethOp];
      if (request.target === 'beautySuite') {
        ops.push(
          {
            id: 'op_dodge_1',
            op: 'masked',
            enabled: true,
            label: '3D Dodge (Highlights)',
            params: {
              role: 'custom',
              retouchRole: 'dodge',
              opacity: 75,
              invert: false,
              mask: { shapes: [regions[0].shape] },
              ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: 0.18 } }],
            },
          },
          {
            id: 'op_burn_1',
            op: 'masked',
            enabled: true,
            label: '3D Burn (Contour)',
            params: {
              role: 'custom',
              retouchRole: 'burn',
              opacity: 75,
              invert: false,
              mask: { shapes: [regions[0].shape] },
              ops: [{ id: 'sub_1', op: 'exposure', enabled: true, params: { ev: -0.18 } }],
            },
          },
        );
      }
      return Promise.resolve({
        method,
        regions,
        suggestedOp: ops[0] ?? null,
        suggestedOps: ops,
      });
    }

    if (request.target === 'glasses') {
      const range = { l: { min: 0.72, feather: 0.08 } };
      const regions = seeds.map((s, idx) => {
        const rx = 0.065;
        const ry = 0.04;
        const shape = {
          id: `sh_glasses_${idx + 1}`,
          kind: 'polygon',
          mode: 'add',
          enabled: true,
          strength: 1,
          feather: 0.008,
          points: [
            [Math.max(0, s.x - rx), Math.max(0, s.y - ry)],
            [Math.min(1, s.x + rx), Math.max(0, s.y - ry)],
            [Math.min(1, s.x + rx), Math.min(1, s.y + ry)],
            [Math.max(0, s.x - rx), Math.min(1, s.y + ry)],
          ],
        };
        return {
          id: `glasses_${idx + 1}`,
          label: `Glasses ${idx + 1}`,
          confidence: 0.85,
          bounds: {
            x: Math.max(0, s.x - rx),
            y: Math.max(0, s.y - ry),
            width: rx * 2,
            height: ry * 2,
          },
          shape,
          range,
          floorB: 0,
        };
      });
      const suggestedOp: EditOp = {
        id: 'op_glasses_1',
        op: 'masked',
        enabled: true,
        label: 'Glasses glare reduction',
        params: {
          role: 'custom',
          retouchRole: 'glasses',
          opacity: 90,
          invert: false,
          mask: { shapes: regions.map((r) => r.shape), range },
          ops: [
            { id: 'sub_1', op: 'highlights', enabled: true, params: { value: -45 } },
            {
              id: 'sub_2',
              op: 'neutralize',
              enabled: true,
              params: {
                yellowReduce: 35,
                redReduce: 40,
                floorB: 0,
                warmthPreserve: 30,
                lift: 0,
              },
            },
            { id: 'sub_3', op: 'contrast', enabled: true, params: { value: -10 } },
          ],
        },
      };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'catchlight') {
      const regions = seeds.map((s, idx) => {
        const r = 0.004;
        const shape = {
          id: `sh_catchlight_${idx + 1}`,
          kind: 'radial',
          mode: 'add',
          enabled: true,
          strength: 1,
          cx: s.x,
          cy: s.y,
          rx: r,
          ry: r,
          angle: 0,
          feather: 0.75,
        };
        return {
          id: `catchlight_${idx + 1}`,
          label: `Catchlight ${idx + 1}`,
          confidence: 0.9,
          bounds: { x: Math.max(0, s.x - r), y: Math.max(0, s.y - r), width: r * 2, height: r * 2 },
          shape,
          range: {},
          floorB: 0,
        };
      });
      const suggestedOp: EditOp = {
        id: 'op_catchlight_1',
        op: 'masked',
        enabled: true,
        label: 'Eye catchlights',
        params: {
          role: 'eyes',
          retouchRole: 'catchlight',
          opacity: 55,
          invert: false,
          mask: { shapes: regions.map((r) => r.shape) },
          ops: [
            { id: 'sub_1', op: 'exposure', enabled: true, params: { ev: 0.55 } },
            { id: 'sub_2', op: 'whites', enabled: true, params: { value: 25 } },
          ],
        },
      };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'skinTone') {
      const range = {
        l: { min: 0.16, max: 0.92, feather: 0.08 },
        a: { min: -0.02, max: 0.18, feather: 0.035 },
        b: { min: -0.02, max: 0.2, feather: 0.04 },
      };
      const regions = seeds.map((s, idx) => {
        const shape = {
          id: `sh_skintone_${idx + 1}`,
          kind: 'radial',
          mode: 'add',
          enabled: true,
          strength: 1,
          cx: s.x,
          cy: s.y,
          rx: 0.14,
          ry: 0.18,
          angle: 0,
          feather: 0.45,
        };
        return {
          id: `skin_tone_${idx + 1}`,
          label: `Skin tone ${idx + 1}`,
          confidence: 0.88,
          bounds: {
            x: Math.max(0, s.x - 0.14),
            y: Math.max(0, s.y - 0.18),
            width: 0.28,
            height: 0.36,
          },
          shape,
          range,
          floorB: 0,
        };
      });
      const suggestedOp: EditOp = {
        id: 'op_skin_tone_1',
        op: 'masked',
        enabled: true,
        label: 'Skin tone balance',
        params: {
          role: 'custom',
          retouchRole: 'skin',
          opacity: 100,
          invert: false,
          mask: { shapes: regions.map((r) => r.shape), range },
          ops: [
            {
              id: 'sub_1',
              op: 'skinTone',
              enabled: true,
              params: {
                uniformity: 35,
                rednessReduce: 30,
                targetHueRad: 0.78,
                targetChroma: 0.085,
                hueShift: 0,
                protectLips: true,
              },
            },
          ],
        },
      };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    if (request.target === 'eyes' || request.target === 'iris') {
      const isIris = request.target === 'iris';
      const regions = seeds.map((s, idx) => {
        const rx = isIris ? 0.014 : 0.032;
        const ry = isIris ? 0.014 : 0.014;
        const shape = isIris
          ? {
              id: `sh_iris_${idx + 1}`,
              kind: 'radial',
              mode: 'add',
              enabled: true,
              strength: 1,
              cx: s.x,
              cy: s.y,
              rx,
              ry,
              angle: 0,
              feather: 0.35,
            }
          : {
              id: `sh_eye_${idx + 1}`,
              kind: 'polygon',
              mode: 'add',
              enabled: true,
              strength: 1,
              feather: 0.003,
              points: [
                [Math.max(0, s.x - rx), s.y],
                [s.x, Math.max(0, s.y - ry)],
                [Math.min(1, s.x + rx), s.y],
                [s.x, Math.min(1, s.y + ry)],
              ],
            };
        return {
          id: `${isIris ? 'iris' : 'eye'}_${idx + 1}`,
          label: idx === 0 ? (isIris ? 'Iris' : 'Eye') : `${isIris ? 'Iris' : 'Eye'} ${idx + 1}`,
          confidence: 0.88,
          bounds: {
            x: Math.max(0, s.x - rx),
            y: Math.max(0, s.y - ry),
            width: rx * 2,
            height: ry * 2,
          },
          shape,
          range: isIris
            ? { l: { min: 0.08, max: 0.8, feather: 0.06 } }
            : {
                l: { min: 0.14, max: 0.94, feather: 0.06 },
                a: { max: 0.075, feather: 0.025 },
              },
          floorB: 0.025,
        };
      });
      const suggestedOp: EditOp = isIris
        ? {
            id: 'op_iris_1',
            op: 'masked',
            enabled: true,
            label: 'Iris clarity',
            params: {
              role: 'eyes',
              retouchRole: 'iris',
              opacity: 100,
              invert: false,
              mask: {
                shapes: regions.map((r) => r.shape),
                range: regions[0].range,
              },
              ops: [
                { id: 'sub_1', op: 'sharpen', enabled: true, params: { amount: 30, radius: 0.7 } },
                { id: 'sub_2', op: 'shadows', enabled: true, params: { value: 14 } },
                { id: 'sub_3', op: 'vibrance', enabled: true, params: { value: 12 } },
              ],
            },
          }
        : {
            id: 'op_eyes_1',
            op: 'masked',
            enabled: true,
            label: 'Eye brightening',
            params: {
              role: 'eyes',
              opacity: 100,
              invert: false,
              mask: {
                shapes: regions.map((r) => r.shape),
                range: regions[0].range,
              },
              ops: [
                {
                  id: 'sub_1',
                  op: 'neutralize',
                  enabled: true,
                  params: {
                    yellowReduce: 20,
                    redReduce: 35,
                    floorB: 0.025,
                    warmthPreserve: 45,
                    lift: 15,
                  },
                },
                {
                  id: 'sub_2',
                  op: 'sharpen',
                  enabled: true,
                  params: { amount: 25, radius: 0.7 },
                },
              ],
            },
          };
      return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
    }

    const regions = seeds.map((s, idx) => {
      const rx = 0.05;
      const ry = 0.02;
      const points: [number, number][] = [
        [Math.max(0, s.x - rx), s.y],
        [s.x, Math.max(0, s.y - ry)],
        [Math.min(1, s.x + rx), s.y],
        [s.x, Math.min(1, s.y + ry)],
      ];
      return {
        id: `teeth_${idx + 1}`,
        label: idx === 0 ? 'Teeth' : `Teeth ${idx + 1}`,
        confidence: 0.9,
        bounds: {
          x: Math.max(0, s.x - rx),
          y: Math.max(0, s.y - ry),
          width: rx * 2,
          height: ry * 2,
        },
        shape: {
          id: `sh_teeth_${idx + 1}`,
          kind: 'polygon',
          mode: 'add',
          enabled: true,
          strength: 1,
          feather: 0.004,
          points,
        },
        range: {
          l: { min: 0.24, max: 0.94, feather: 0.08 },
          a: { max: 0.072, feather: 0.025 },
        },
        floorB: 0.035,
      };
    });
    const suggestedOp: EditOp = {
      id: 'op_teeth_1',
      op: 'masked',
      enabled: true,
      label: 'Teeth whitening',
      params: {
        role: 'teeth',
        opacity: 100,
        invert: false,
        mask: {
          shapes: regions.map((r) => r.shape),
          range: regions[0].range,
        },
        ops: [
          {
            id: 'sub_1',
            op: 'exposure',
            enabled: true,
            params: { ev: 0.29 },
          },
          {
            id: 'sub_2',
            op: 'neutralize',
            enabled: true,
            params: {
              yellowReduce: 65,
              redReduce: 20,
              floorB: 0.02,
              warmthPreserve: 20,
              lift: 45,
            },
          },
        ],
      },
    };
    return Promise.resolve({ method, regions, suggestedOp, suggestedOps: [suggestedOp] });
  }

  async applyPortraitProfile(request: PortraitProfileRequest): Promise<PortraitProfileBatchResult> {
    this.portraitProfileCalls.push(structuredClone(request));
    if (this.failPortraitProfile) throw this.failPortraitProfile;
    if (this.readOnly) throw READ_ONLY_ERROR;
    const items: ItemState[] = [];
    let applied = 0;
    let skipped = 0;
    for (const id of request.photoIds) {
      const resp = await this.detectPortraitMasks({
        scanId: request.scanId,
        photoId: id,
        target: request.target,
        intensity: request.intensity,
        style: request.style,
      });
      const generated = resp.suggestedOps?.length
        ? resp.suggestedOps
        : resp.suggestedOp
          ? [resp.suggestedOp]
          : [];
      if (generated.length === 0) {
        skipped += 1;
        continue;
      }
      const existing = (await this.getSidecar(request.scanId, id)).ops;
      await this.saveSidecar(request.scanId, id, [...existing, ...generated.map(cloneOp)]);
      items.push(this.currentState(id));
      applied += 1;
    }
    return { items, applied, skipped };
  }

  async applyHeadshotFraming(request: HeadshotFramingRequest): Promise<HeadshotFramingResult> {
    this.headshotFramingCalls.push(structuredClone(request));
    if (this.failHeadshotFraming) throw this.failHeadshotFraming;
    if (!request.dryRun && this.readOnly) throw READ_ONLY_ERROR;
    const aspect = request.preset === 'square1x1' ? '1:1' : 'free';
    const items: ItemState[] = [];
    const suggestedOps: HeadshotFramingItem[] = [];
    for (const id of request.photoIds) {
      const cropOp: EditOp = {
        id: 'op_headshot_crop',
        op: 'crop',
        enabled: true,
        label: 'Headshot framing',
        params: {
          x: 0.12,
          y: 0.08,
          width: 0.76,
          height: 0.76,
          angle: request.straighten === false ? 0 : -1.5,
          aspect,
        },
      };
      suggestedOps.push({ photoId: id, cropOp });
      if (!request.dryRun) {
        const existing = (await this.getSidecar(request.scanId, id)).ops.filter(
          (o) => o.op !== 'crop',
        );
        await this.saveSidecar(request.scanId, id, [...existing, cropOp]);
        items.push(this.currentState(id));
      }
    }
    return { applied: suggestedOps.length, skipped: 0, items, suggestedOps };
  }

  async matchSeriesLook(request: SeriesMatchRequest): Promise<SeriesMatchResult> {
    this.seriesMatchCalls.push(structuredClone(request));
    if (this.failSeriesMatch) throw this.failSeriesMatch;
    if (this.readOnly) throw READ_ONLY_ERROR;
    const items: ItemState[] = [];
    let applied = 0;
    let skipped = 0;
    for (const id of request.targetPhotoIds) {
      if (id === request.referencePhotoId) {
        skipped += 1;
        continue;
      }
      const existing = (await this.getSidecar(request.scanId, id)).ops.filter(
        (o) => o.id !== 'op_series_exp' && o.id !== 'op_series_wb',
      );
      const next: EditOp[] = [...existing];
      if (request.matchWhiteBalance !== false) {
        next.push({
          id: 'op_series_wb',
          op: 'whiteBalance',
          enabled: true,
          label: 'Series match',
          params: { temperature: 6, tint: 2 },
        });
      }
      if (request.matchExposure !== false) {
        next.push({
          id: 'op_series_exp',
          op: 'exposure',
          enabled: true,
          label: 'Series match',
          params: { ev: 0.45 },
        });
      }
      await this.saveSidecar(request.scanId, id, next);
      items.push(this.currentState(id));
      applied += 1;
    }
    return { applied, skipped, items };
  }

  async batchApplyOps(
    scanId: string,
    photoIds: readonly string[],
    ops: readonly EditOpTemplate[],
    mode: BatchOpMode,
  ): Promise<ItemState[]> {
    const cloned = ops.map((o) => structuredClone(o));
    this.batchApplyCalls.push({ scanId, photoIds: [...photoIds], ops: cloned, mode });
    if (this.failBatchApply) throw this.failBatchApply;
    if (this.readOnly) throw READ_ONLY_ERROR;
    const out: ItemState[] = [];
    for (const id of photoIds) {
      const existing = (await this.getSidecar(scanId, id)).ops;
      const toOp = (t: EditOpTemplate): EditOp => ({
        id: `op_b${++this.batchOpCounter}`,
        op: t.op,
        enabled: t.enabled,
        ...(t.label !== undefined ? { label: t.label } : {}),
        params: structuredClone(t.params),
      });
      let next: EditOp[];
      if (mode === 'append') {
        next = [...existing, ...cloned.map(toOp)];
      } else if (mode === 'replaceAll') {
        next = [...existing.filter((o) => !isKnownOp(o.op)), ...cloned.map(toOp)];
      } else {
        next = existing.map(cloneOp);
        for (const tpl of cloned) {
          let idx = -1;
          for (let i = next.length - 1; i >= 0; i--) {
            if (next[i].op === tpl.op) {
              idx = i;
              break;
            }
          }
          if (idx >= 0) {
            next[idx] = {
              ...next[idx],
              enabled: tpl.enabled,
              ...(tpl.label !== undefined ? { label: tpl.label } : {}),
              params: structuredClone(tpl.params),
            };
          } else {
            next.push(toOp(tpl));
          }
        }
      }
      await this.saveSidecar(scanId, id, next);
      out.push(this.currentState(id));
    }
    return out;
  }

  listPresets(): Promise<EditPreset[]> {
    return Promise.resolve(this.presets.map((p) => structuredClone(p)));
  }

  savePreset(name: string, ops: readonly EditOpTemplate[]): Promise<EditPreset> {
    if (this.failSavePreset) return Promise.reject(this.failSavePreset);
    if (this.readOnly) return Promise.reject(READ_ONLY_ERROR);
    const trimmed = name.trim();
    const slug =
      trimmed
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'preset';
    const preset: EditPreset = {
      slug,
      name: trimmed,
      ops: ops.map((o) => structuredClone(o)),
      updatedAt: new Date().toISOString(),
    };
    const idx = this.presets.findIndex((p) => p.slug === slug);
    if (idx >= 0) this.presets[idx] = preset;
    else this.presets.push(preset);
    return Promise.resolve(structuredClone(preset));
  }

  deletePreset(slug: string): Promise<void> {
    if (this.failDeletePreset) return Promise.reject(this.failDeletePreset);
    if (this.readOnly) return Promise.reject(READ_ONLY_ERROR);
    const idx = this.presets.findIndex((p) => p.slug === slug);
    if (idx >= 0) this.presets.splice(idx, 1);
    return Promise.resolve();
  }

  pickExportFolder(): Promise<string | null> {
    return Promise.resolve(this.pickedExportFolder);
  }

  listExportProfiles(): Promise<ExportProfile[]> {
    return Promise.resolve(this.exportProfiles.map((p) => structuredClone(p)));
  }

  saveExportProfile(request: SaveExportProfileRequest): Promise<ExportProfile> {
    if (this.failSaveExportProfile) return Promise.reject(this.failSaveExportProfile);
    const trimmed = request.name.trim();
    if (!trimmed) {
      return Promise.reject({
        code: 'invalid_settings',
        message: 'profile name required',
      } satisfies FsError);
    }
    let slug =
      trimmed
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'profile';
    if (this.exportProfiles.some((p) => p.builtin && p.slug === slug)) {
      slug = `${slug}-custom`;
    }
    const saved: ExportProfile = {
      slug,
      name: trimmed,
      builtin: false,
      format: request.format,
      quality: request.quality,
      ...(request.bitDepth != null ? { bitDepth: request.bitDepth } : {}),
      maxSide: request.maxSide ?? null,
      colorSpace: request.colorSpace,
      keepExif: request.keepExif,
      ...(request.nameTemplate ? { nameTemplate: request.nameTemplate } : {}),
      ...(request.outputSharpen != null ? { outputSharpen: request.outputSharpen } : {}),
      ...(request.watermark ? { watermark: structuredClone(request.watermark) } : {}),
      updatedAt: new Date().toISOString(),
    };
    const idx = this.exportProfiles.findIndex((p) => p.slug === slug && !p.builtin);
    if (idx >= 0) this.exportProfiles[idx] = saved;
    else this.exportProfiles.push(saved);
    return Promise.resolve(structuredClone(saved));
  }

  deleteExportProfile(slug: string): Promise<void> {
    if (this.failDeleteExportProfile) return Promise.reject(this.failDeleteExportProfile);
    const idx = this.exportProfiles.findIndex((p) => p.slug === slug);
    if (idx < 0) {
      return Promise.reject({ code: 'not_found', message: 'not found' } satisfies FsError);
    }
    if (this.exportProfiles[idx].builtin) {
      return Promise.reject({
        code: 'invalid_settings',
        message: 'cannot delete built-in profile',
      } satisfies FsError);
    }
    this.exportProfiles.splice(idx, 1);
    return Promise.resolve();
  }

  listProofingPicks(): Promise<ProofingGalleryPicks[]> {
    return Promise.resolve(this.proofingPicks.map((g) => structuredClone(g)));
  }

  analyzePortraitQuality(request: AnalyzeQualityRequest): Promise<AnalyzeQualityResponse> {
    const cloned = structuredClone(request);
    this.analyzeQualityCalls.push(cloned);
    if (this.qualityResponder) return this.qualityResponder(cloned);
    if (this.failAnalyzeQuality) return Promise.reject(this.failAnalyzeQuality);
    if (request.photoIds.length === 0 || request.photoIds.length > 200) {
      return Promise.reject({
        code: 'invalid_argument',
        message: 'photoIds must contain between 1 and 200 entries',
      } satisfies FsError);
    }
    const items: PhotoQualityReport[] = request.photoIds.map((photoId, idx) => {
      const preset = this.qualityByPhoto.get(photoId);
      if (preset) return structuredClone(preset);
      const sharpness = Math.max(40, 84 - (idx % 5) * 6);
      return {
        photoId,
        faceCount: 1,
        anyClosed: false,
        anySquinting: false,
        bestSharpness: sharpness,
        primaryEye: [0.46, 0.36],
        faces: [
          {
            faceIndex: 0,
            bounds: { x: 0.3, y: 0.2, width: 0.4, height: 0.5 },
            leftEye: [0.46, 0.36],
            rightEye: [0.56, 0.36],
            bestEye: [0.46, 0.36],
            ear: 0.29,
            blink: 'open',
            sharpness,
          },
        ],
      };
    });
    return Promise.resolve({ items });
  }

  exportPhotos(
    request: ExportRequest,
    options: StreamOptions<ExportEvent>,
  ): Promise<ExportStarted> {
    if (this.failExport) return Promise.reject(this.failExport);
    if (this.readOnly && request.destination.kind !== 'download') {
      return Promise.reject(READ_ONLY_ERROR);
    }
    const run: ExportRun = {
      request: structuredClone(request),
      signal: options.signal,
      emit: (e) => {
        if (!options.signal?.aborted) options.onEvent(e);
      },
      lose: () => {
        if (!options.signal?.aborted) options.onLost?.();
      },
    };
    this.exportRuns.push(run);
    const total = request.photoIds.length;
    if (!this.manualExport) {
      queueMicrotask(() => {
        run.emit({ kind: 'started', total });
        request.photoIds.forEach((id, i) => {
          run.emit({
            kind: 'fileDone',
            id,
            outputName: `${id}.${request.format === 'jpeg' ? 'jpg' : request.format}`,
            done: i + 1,
            total,
          });
        });
        run.emit({
          kind: 'done',
          written: total,
          skipped: 0,
          failed: 0,
          durationMs: 12,
          ...(request.destination.kind === 'download' ? { downloadToken: 'tok-test-123' } : {}),
        });
      });
    }
    return Promise.resolve({ total });
  }

  exportDownloadUrl(token: string): string {
    return `export/${encodeURIComponent(token)}`;
  }

  private currentState(photoId: string): ItemState {
    const existing = this.states.get(photoId);
    if (existing) return existing;
    const stored = this.sidecars.get(photoId);
    const entry = this.entries.get(photoId);
    const editHash = stored?.editHash ?? entry?.editHash ?? null;
    const label = stored?.label ?? entry?.variantLabel ?? null;
    return {
      ...emptyItemState(photoId),
      ...(stored ? { tags: stored.tags, opCount: stored.ops.filter((o) => o.enabled).length } : {}),
      ...(editHash ? { editHash } : {}),
      ...(label ? { variantLabel: label } : {}),
    };
  }
}
