import type { PhotoEntry } from '../photos/photos.models';

/** Mirror of Rust `model.rs` / `sidecar.rs` (design 002 §5.1); every change on both sides. */

export type ColorLabel = 'red' | 'yellow' | 'green' | 'blue';
export const COLOR_LABELS: readonly ColorLabel[] = ['red', 'yellow', 'green', 'blue'];

export type Rating = 0 | 1 | 2 | 3 | 4 | 5;
export const RATINGS: readonly Rating[] = [0, 1, 2, 3, 4, 5];

/** Tags attached to a photo or development variant (E21–E23). */
export interface PhotoTags {
  readonly rating: Rating;
  readonly color: ColorLabel | null;
  readonly rejected: boolean;
  readonly updatedAt?: string;
}

/** Partial tag update sent to `set_tags`: omitted fields stay unchanged, `color: null` clears it. */
export interface PhotoTagsPatch {
  readonly rating?: Rating;
  readonly color?: ColorLabel | null;
  readonly rejected?: boolean;
}

/** Per-item tag and edit state, kept beside `PhotoEntry` to preserve object identity (A30). */
export interface ItemState {
  readonly id: string;
  readonly tags: PhotoTags;
  readonly editHash?: string;
  readonly opCount: number;
  readonly variantLabel?: string;
}

/** Result of `create_variant` (design 002 §5.3). */
export interface CreatedVariant {
  readonly entry: PhotoEntry;
  readonly state: ItemState;
}

/** Single non-destructive edit operation in a sidecar recipe (design 002 §4, A50, A52). */
export interface EditOp {
  readonly id: string;
  readonly op: string;
  readonly enabled: boolean;
  readonly label?: string;
  readonly params: Record<string, unknown>;
  readonly [extra: string]: unknown;
}

/** Optional UI workflow role on a `masked` op (design 009 §2 E36, excluded from `editHash`). */
export type MaskRole = 'teeth' | 'eyes' | 'sky' | 'custom';
/** Optional fine-grained portrait retouch role on a `masked` op (`A77`, excluded from `editHash`). */
export type MaskRetouchRole =
  | 'skin'
  | 'underEyes'
  | 'wrinkles'
  | 'iris'
  | 'lips'
  | 'dodge'
  | 'burn'
  | 'glasses'
  | 'catchlight'
  | 'subject'
  | 'background';
export type MaskCombineMode = 'add' | 'subtract' | 'intersect';

export interface MaskShapeBase {
  readonly id: string;
  readonly enabled?: boolean;
  readonly mode?: MaskCombineMode;
  readonly strength?: number;
}

export interface MaskPolygonShape extends MaskShapeBase {
  readonly kind: 'polygon';
  readonly points: readonly (readonly [number, number])[];
  readonly feather?: number;
}

export interface BrushAutoMask {
  readonly strength: number;
  readonly refLab: readonly [number, number, number];
  readonly tolerance: number;
}

export interface MaskBrushShape extends MaskShapeBase {
  readonly kind: 'brush';
  readonly points: readonly (readonly [number, number])[];
  readonly radius: number;
  readonly softness?: number;
  readonly autoMask?: BrushAutoMask | null;
}

export interface MaskRadialShape extends MaskShapeBase {
  readonly kind: 'radial';
  readonly cx: number;
  readonly cy: number;
  readonly rx: number;
  readonly ry: number;
  readonly angle?: number;
  readonly feather?: number;
}

export interface MaskLinearShape extends MaskShapeBase {
  readonly kind: 'linear';
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export type MaskShape = MaskPolygonShape | MaskBrushShape | MaskRadialShape | MaskLinearShape;

export interface OklabRangeBand {
  readonly min?: number | null;
  readonly max?: number | null;
  readonly feather?: number;
}

export interface OklabRange {
  readonly l?: OklabRangeBand | null;
  readonly a?: OklabRangeBand | null;
  readonly b?: OklabRangeBand | null;
}

export interface MaskDefinition {
  readonly shapes: readonly MaskShape[];
  readonly range?: OklabRange | null;
}

export interface MaskedOpParams {
  readonly role?: MaskRole | null;
  readonly retouchRole?: MaskRetouchRole | string | null;
  readonly opacity?: number;
  readonly invert?: boolean;
  readonly mask: MaskDefinition;
  readonly ops: readonly EditOp[];
}

export interface NeutralizeOpParams {
  readonly yellowReduce?: number;
  readonly redReduce?: number;
  readonly floorB?: number;
  readonly warmthPreserve?: number;
  readonly lift?: number;
}

export interface ColorGradeZone {
  readonly hue: number;
  readonly sat: number;
  readonly lum: number;
}

export interface ColorGradingOpParams {
  readonly shadows?: ColorGradeZone;
  readonly midtones?: ColorGradeZone;
  readonly highlights?: ColorGradeZone;
  readonly balance?: number;
  readonly blending?: number;
}

export type SpotHealMode = 'heal' | 'clone';

export interface SpotHealEntry {
  readonly id: string;
  readonly enabled?: boolean;
  readonly mode?: SpotHealMode;
  readonly target: readonly [number, number];
  readonly source: readonly [number, number];
  readonly radius: number;
  readonly feather?: number;
  readonly opacity?: number;
}

export interface SpotHealOpParams {
  readonly spots: readonly SpotHealEntry[];
}

export interface LineHealStroke {
  readonly id: string;
  readonly enabled?: boolean;
  readonly mode?: SpotHealMode;
  readonly points: readonly (readonly [number, number])[];
  readonly offset: readonly [number, number];
  readonly width: number;
  readonly feather?: number;
  readonly opacity?: number;
}

export interface LineHealOpParams {
  readonly strokes: readonly LineHealStroke[];
}

export interface SkinToneOpParams {
  readonly uniformity?: number;
  readonly rednessReduce?: number;
  readonly targetHueRad?: number;
  readonly targetChroma?: number;
  readonly hueShift?: number;
  readonly protectLips?: boolean;
}

export interface SkinSmoothOpParams {
  readonly smoothness?: number;
  readonly texturePreserve?: number;
  readonly colorEvenness?: number;
  readonly shineReduce?: number;
  readonly radius?: number;
  readonly edgeProtect?: number;
}

export interface WrinkleReduceOpParams {
  readonly strength?: number;
  readonly radius?: number;
  readonly depthProtect?: number;
  readonly texturePreserve?: number;
  readonly colorEven?: number;
}

export interface FaceContourAnchors {
  readonly foreheadTop: readonly [number, number];
  readonly chinTip: readonly [number, number];
  readonly jawLeft: readonly [number, number];
  readonly jawRight: readonly [number, number];
  readonly cheekLeft: readonly [number, number];
  readonly cheekRight: readonly [number, number];
  readonly eyeLeft: readonly [number, number];
  readonly eyeRight: readonly [number, number];
  readonly eyeLeftOuter: readonly [number, number];
  readonly eyeRightOuter: readonly [number, number];
  readonly noseBridge: readonly [number, number];
  readonly noseTip: readonly [number, number];
  readonly noseLeft: readonly [number, number];
  readonly noseRight: readonly [number, number];
  readonly mouthLeft: readonly [number, number];
  readonly mouthRight: readonly [number, number];
  readonly faceWidth: number;
  readonly rollRad?: number;
}

export interface FaceContourSliders {
  readonly jawSlim?: number;
  readonly cheekWidth?: number;
  readonly chinLength?: number;
  readonly chinWidth?: number;
  readonly foreheadHeight?: number;
  readonly eyeSize?: number;
  readonly eyeSpacing?: number;
  readonly eyeTilt?: number;
  readonly noseWidth?: number;
  readonly noseBridge?: number;
  readonly noseLift?: number;
  readonly mouthWidth?: number;
  readonly lipFullness?: number;
  readonly smile?: number;
}

export type FaceContourSliderKey = keyof FaceContourSliders;

export interface FaceContourFace {
  readonly id: string;
  readonly enabled?: boolean;
  readonly anchors: FaceContourAnchors;
  readonly sliders?: FaceContourSliders;
}

export interface FaceContourOpParams {
  readonly faces: readonly FaceContourFace[];
}

export interface BokehMatte {
  readonly w: number;
  readonly h: number;
  readonly alpha: string;
}

export interface PortraitBokehOpParams {
  readonly blur?: number;
  readonly radius?: number;
  readonly bgExposure?: number;
  readonly bgSaturation?: number;
  readonly edgeFeather?: number;
  readonly matte: BokehMatte;
}

export type MaskTarget =
  | 'teeth'
  | 'eyes'
  | 'iris'
  | 'glasses'
  | 'catchlight'
  | 'blemishes'
  | 'skin'
  | 'skinTone'
  | 'underEyes'
  | 'wrinkles'
  | 'faceContour'
  | 'lips'
  | 'dodgeBurn'
  | 'quickPortrait'
  | 'beautySuite'
  | 'subject'
  | 'background'
  | 'portraitBokeh';
export type DetectMasksMethod = 'seed' | 'autoFace';
export type PortraitStyle = 'natural' | 'studio' | 'editorial';

export interface MaskSeedPoint {
  readonly x: number;
  readonly y: number;
}

export interface DetectMasksRequest {
  readonly scanId: string;
  readonly photoId: string;
  readonly target: MaskTarget;
  readonly opsBefore?: readonly EditOp[];
  readonly seeds?: readonly MaskSeedPoint[];
  readonly faceIndices?: readonly number[];
  readonly intensity?: number;
  readonly style?: PortraitStyle;
}

export interface PortraitProfileRequest {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly target: 'quickPortrait' | 'beautySuite';
  readonly style: PortraitStyle;
  readonly intensity: number;
}

export interface PortraitProfileBatchResult {
  readonly items: readonly ItemState[];
  readonly applied: number;
  readonly skipped: number;
}

/** Standardized headshot aspect presets (`A83`, `E53`). */
export type HeadshotPreset = 'square1x1' | 'portrait4x5' | 'classic2x3' | 'passport';

/** Request payload for `apply_headshot_framing` (`A83`, `E53`). */
export interface HeadshotFramingRequest {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly preset: HeadshotPreset;
  readonly eyeLine?: number;
  readonly faceScale?: number;
  readonly straighten?: boolean;
  readonly dryRun?: boolean;
}

/** Per-photo suggested `crop` op returned by `apply_headshot_framing` (`A83`). */
export interface HeadshotFramingItem {
  readonly photoId: string;
  readonly cropOp: EditOp;
}

/** Response payload of `apply_headshot_framing` (`A83`). */
export interface HeadshotFramingResult {
  readonly applied: number;
  readonly skipped: number;
  readonly items: readonly ItemState[];
  readonly suggestedOps: readonly HeadshotFramingItem[];
}

/** Request payload for `match_series_look` (`A84`, `E54`). */
export interface SeriesMatchRequest {
  readonly scanId: string;
  readonly referencePhotoId: string;
  readonly targetPhotoIds: readonly string[];
  readonly matchExposure?: boolean;
  readonly matchWhiteBalance?: boolean;
  readonly strength?: number;
}

/** Response payload of `match_series_look` (`A84`). */
export interface SeriesMatchResult {
  readonly applied: number;
  readonly skipped: number;
  readonly items: readonly ItemState[];
}

export interface DetectedMaskBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DetectedMaskRegion {
  readonly id: string;
  readonly label: string;
  readonly confidence: number;
  readonly bounds: DetectedMaskBounds;
  readonly shape: Record<string, unknown>;
  readonly range: Record<string, unknown>;
  readonly floorB: number;
}

export interface DetectMasksResponse {
  readonly method: DetectMasksMethod;
  readonly regions: readonly DetectedMaskRegion[];
  readonly suggestedOp: EditOp | null;
  readonly suggestedOps?: readonly EditOp[];
}

/** Eye openness classification derived from FaceMesh Eye Aspect Ratio (`A79`). */
export type EyeBlinkState = 'open' | 'squinting' | 'closed';

/** Per-face eye sharpness and blink analysis report (`A79`). */
export interface FaceQualityReport {
  readonly faceIndex: number;
  readonly bounds: DetectedMaskBounds;
  readonly leftEye: readonly [number, number];
  readonly rightEye: readonly [number, number];
  readonly bestEye: readonly [number, number];
  readonly ear: number;
  readonly blink: EyeBlinkState;
  readonly sharpness: number;
}

/** Per-photo portrait quality summary (`A79`, `E47`, `E49`). */
export interface PhotoQualityReport {
  readonly photoId: string;
  readonly faceCount: number;
  readonly anyClosed: boolean;
  readonly anySquinting: boolean;
  readonly bestSharpness: number;
  readonly primaryEye: readonly [number, number] | null;
  readonly faces: readonly FaceQualityReport[];
}

/** Request payload for `analyze_portrait_quality` (`A79`, read-only). */
export interface AnalyzeQualityRequest {
  readonly scanId: string;
  readonly photoIds: readonly string[];
}

/** Response payload of `analyze_portrait_quality` (`A79`). */
export interface AnalyzeQualityResponse {
  readonly items: readonly PhotoQualityReport[];
}

/** Full photo or variant sidecar loaded by `get_sidecar` / saved by `save_sidecar`. */
export interface PhotoSidecar {
  readonly source: string;
  readonly variant: string | null;
  readonly label: string | null;
  readonly tags: PhotoTags;
  readonly ops: EditOp[];
  readonly editHash: string | null;
  readonly updatedAt: string | null;
}

/** Reusable edit op template without photo-local `id` (presets & `batch_apply_ops`, A58). */
export interface EditOpTemplate {
  readonly op: string;
  readonly enabled: boolean;
  readonly label?: string;
  readonly params: Record<string, unknown>;
}

/** Saved edit preset stored in `<config>/presets/<slug>.json` (A58). */
export interface EditPreset {
  readonly slug: string;
  readonly name: string;
  readonly ops: EditOpTemplate[];
  readonly updatedAt: string;
}

export const BATCH_OP_MODES = ['replaceTypes', 'append', 'replaceAll'] as const;
export type BatchOpMode = (typeof BATCH_OP_MODES)[number];

export const EXPORT_FORMATS = ['jpeg', 'png', 'webp', 'tiff'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_COLOR_SPACES = ['srgb', 'displayP3', 'original'] as const;
export type ExportColorSpace = (typeof EXPORT_COLOR_SPACES)[number];

export const CONFLICT_POLICIES = ['unique', 'skip', 'overwrite'] as const;
export type ConflictPolicy = (typeof CONFLICT_POLICIES)[number];

export type ExportDestination =
  | { readonly kind: 'subfolder'; readonly name: string }
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'download' };

export const WATERMARK_POSITIONS = ['bottomRight', 'bottomLeft', 'center', 'tiled'] as const;
export type WatermarkPosition = (typeof WATERMARK_POSITIONS)[number];

export interface WatermarkSpec {
  readonly text: string;
  readonly position: WatermarkPosition;
  readonly opacity: number;
  readonly scale: number;
}

/** Parameters for `export_photos` (A56, A57, A87, E33). */
export interface ExportRequest {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly format: ExportFormat;
  readonly quality: number;
  readonly bitDepth?: 8 | 16;
  readonly maxSide?: number | null;
  readonly colorSpace: ExportColorSpace;
  readonly keepExif: boolean;
  readonly destination: ExportDestination;
  readonly conflict: ConflictPolicy;
  readonly nameTemplate?: string;
  readonly outputSharpen?: number | null;
  readonly watermark?: WatermarkSpec | null;
}

/** Built-in or user-saved export profile under `<config>/export-profiles/` (`A87`). */
export interface ExportProfile {
  readonly slug: string;
  readonly name: string;
  readonly builtin: boolean;
  readonly format: ExportFormat;
  readonly quality: number;
  readonly bitDepth?: 8 | 16 | null;
  readonly maxSide?: number | null;
  readonly colorSpace: ExportColorSpace;
  readonly keepExif: boolean;
  readonly nameTemplate?: string | null;
  readonly outputSharpen?: number | null;
  readonly watermark?: WatermarkSpec | null;
  readonly updatedAt: string;
}

export interface SaveExportProfileRequest {
  readonly name: string;
  readonly format: ExportFormat;
  readonly quality: number;
  readonly bitDepth?: 8 | 16 | null;
  readonly maxSide?: number | null;
  readonly colorSpace: ExportColorSpace;
  readonly keepExif: boolean;
  readonly nameTemplate?: string | null;
  readonly outputSharpen?: number | null;
  readonly watermark?: WatermarkSpec | null;
}

/** Client selection record stored under `<config>/proofing/<galleryId>.json` (`A88`). */
export interface ProofingPick {
  readonly favorite: boolean;
  readonly rating: number;
  readonly comment: string;
  readonly updatedAt: string;
}

/** Summary of client proofing picks for one gallery (`A88`). */
export interface ProofingGalleryPicks {
  readonly galleryId: string;
  readonly picks: Readonly<Record<string, ProofingPick>>;
}

export interface ExportStarted {
  readonly total: number;
}

export type ExportEvent =
  | { readonly kind: 'started'; readonly total: number }
  | {
      readonly kind: 'fileDone';
      readonly id: string;
      readonly outputName: string;
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly kind: 'fileSkipped';
      readonly id: string;
      readonly reason: string;
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly kind: 'fileFailed';
      readonly id: string;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly path?: string | null;
      };
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly kind: 'done';
      readonly written: number;
      readonly skipped: number;
      readonly failed: number;
      readonly durationMs: number;
      readonly downloadToken?: string;
    }
  | { readonly kind: 'cancelled'; readonly written: number };

export const EMPTY_TAGS: PhotoTags = Object.freeze({
  rating: 0,
  color: null,
  rejected: false,
});

export function emptyItemState(id: string): ItemState {
  return { id, tags: EMPTY_TAGS, opCount: 0 };
}

export function applyTagsPatch(current: PhotoTags, patch: PhotoTagsPatch): PhotoTags {
  return {
    rating: patch.rating !== undefined ? patch.rating : current.rating,
    color: patch.color !== undefined ? patch.color : current.color,
    rejected: patch.rejected !== undefined ? patch.rejected : current.rejected,
    ...(current.updatedAt !== undefined ? { updatedAt: current.updatedAt } : {}),
  };
}
