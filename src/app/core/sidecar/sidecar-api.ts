import { Injectable } from '@angular/core';
import { call, callStream, StreamOptions } from '../backend/call';
import {
  AnalyzeQualityRequest,
  AnalyzeQualityResponse,
  BatchOpMode,
  CreatedVariant,
  DetectMasksRequest,
  DetectMasksResponse,
  EditOp,
  EditOpTemplate,
  EditPreset,
  ExportEvent,
  ExportProfile,
  ExportRequest,
  ExportStarted,
  HeadshotFramingRequest,
  HeadshotFramingResult,
  ItemState,
  PhotoSidecar,
  PhotoTagsPatch,
  PortraitProfileBatchResult,
  PortraitProfileRequest,
  ProofingGalleryPicks,
  SaveExportProfileRequest,
  SeriesMatchRequest,
  SeriesMatchResult,
} from './sidecar.models';

/** Typed facade for sidecar tag, variant, edit, preset and export commands; tests bind `FakeSidecarApi`. */
export abstract class SidecarApi {
  abstract setTags(
    scanId: string,
    photoIds: readonly string[],
    patch: PhotoTagsPatch,
  ): Promise<ItemState[]>;

  abstract createVariant(
    scanId: string,
    sourcePhotoId: string,
    fromPhotoId?: string | null,
    label?: string | null,
  ): Promise<CreatedVariant>;

  abstract renameVariant(scanId: string, photoId: string, label: string | null): Promise<ItemState>;

  abstract deleteVariant(scanId: string, photoId: string): Promise<void>;

  abstract getSidecar(scanId: string, photoId: string): Promise<PhotoSidecar>;

  abstract saveSidecar(
    scanId: string,
    photoId: string,
    ops: readonly EditOp[],
    label?: string | null,
  ): Promise<PhotoSidecar>;

  /** Read-only local portrait mask detection (`A65`, `A68`, `A69`). */
  abstract detectPortraitMasks(request: DetectMasksRequest): Promise<DetectMasksResponse>;

  /** Read-only local portrait eye sharpness and blink analysis (`A79`). */
  abstract analyzePortraitQuality(request: AnalyzeQualityRequest): Promise<AnalyzeQualityResponse>;

  /** Applies a Smart Portrait Profile individually onto a batch of photos (`A78`). */
  abstract applyPortraitProfile(
    request: PortraitProfileRequest,
  ): Promise<PortraitProfileBatchResult>;

  /** Computes and optionally saves auto-headshot framing crops (`A83`, `E53`). */
  abstract applyHeadshotFraming(request: HeadshotFramingRequest): Promise<HeadshotFramingResult>;

  /** Matches exposure and skin-tone white balance to a reference portrait (`A84`, `E54`). */
  abstract matchSeriesLook(request: SeriesMatchRequest): Promise<SeriesMatchResult>;

  abstract batchApplyOps(
    scanId: string,
    photoIds: readonly string[],
    ops: readonly EditOpTemplate[],
    mode: BatchOpMode,
  ): Promise<ItemState[]>;

  abstract listPresets(): Promise<EditPreset[]>;

  abstract savePreset(name: string, ops: readonly EditOpTemplate[]): Promise<EditPreset>;

  abstract deletePreset(slug: string): Promise<void>;

  /** Lists built-in and saved export profiles (`A87`). */
  abstract listExportProfiles(): Promise<ExportProfile[]>;

  /** Saves a custom export profile under `<config>/export-profiles/` (`A87`). */
  abstract saveExportProfile(request: SaveExportProfileRequest): Promise<ExportProfile>;

  /** Deletes a user-saved export profile by slug (`A87`). */
  abstract deleteExportProfile(slug: string): Promise<void>;

  /** Lists client proofing picks stored under `<config>/proofing/` (`A88`). */
  abstract listProofingPicks(): Promise<ProofingGalleryPicks[]>;

  /** Desktop only: native OS folder chooser for export output. */
  abstract pickExportFolder(defaultPath?: string | null): Promise<string | null>;

  abstract exportPhotos(
    request: ExportRequest,
    options: StreamOptions<ExportEvent>,
  ): Promise<ExportStarted>;

  /** Browser only: relative URL for downloading a completed single/ZIP export token. */
  abstract exportDownloadUrl(token: string): string;
}

@Injectable()
export class BackendSidecarApi extends SidecarApi {
  setTags(
    scanId: string,
    photoIds: readonly string[],
    patch: PhotoTagsPatch,
  ): Promise<ItemState[]> {
    return call<ItemState[]>('set_tags', { scanId, photoIds, patch });
  }

  createVariant(
    scanId: string,
    sourcePhotoId: string,
    fromPhotoId?: string | null,
    label?: string | null,
  ): Promise<CreatedVariant> {
    return call<CreatedVariant>('create_variant', {
      scanId,
      sourcePhotoId,
      fromPhotoId: fromPhotoId ?? null,
      label: label ?? null,
    });
  }

  renameVariant(scanId: string, photoId: string, label: string | null): Promise<ItemState> {
    return call<ItemState>('rename_variant', { scanId, photoId, label });
  }

  deleteVariant(scanId: string, photoId: string): Promise<void> {
    return call<void>('delete_variant', { scanId, photoId });
  }

  getSidecar(scanId: string, photoId: string): Promise<PhotoSidecar> {
    return call<PhotoSidecar>('get_sidecar', { scanId, photoId });
  }

  saveSidecar(
    scanId: string,
    photoId: string,
    ops: readonly EditOp[],
    label?: string | null,
  ): Promise<PhotoSidecar> {
    return call<PhotoSidecar>(
      'save_sidecar',
      label === undefined ? { scanId, photoId, ops } : { scanId, photoId, ops, label },
    );
  }

  detectPortraitMasks(request: DetectMasksRequest): Promise<DetectMasksResponse> {
    return call<DetectMasksResponse>('detect_portrait_masks', { request });
  }

  analyzePortraitQuality(request: AnalyzeQualityRequest): Promise<AnalyzeQualityResponse> {
    return call<AnalyzeQualityResponse>('analyze_portrait_quality', { request });
  }

  applyPortraitProfile(request: PortraitProfileRequest): Promise<PortraitProfileBatchResult> {
    return call<PortraitProfileBatchResult>('apply_portrait_profile', { request });
  }

  applyHeadshotFraming(request: HeadshotFramingRequest): Promise<HeadshotFramingResult> {
    return call<HeadshotFramingResult>('apply_headshot_framing', { request });
  }

  matchSeriesLook(request: SeriesMatchRequest): Promise<SeriesMatchResult> {
    return call<SeriesMatchResult>('match_series_look', { request });
  }

  batchApplyOps(
    scanId: string,
    photoIds: readonly string[],
    ops: readonly EditOpTemplate[],
    mode: BatchOpMode,
  ): Promise<ItemState[]> {
    return call<ItemState[]>('batch_apply_ops', { scanId, photoIds, ops, mode });
  }

  listPresets(): Promise<EditPreset[]> {
    return call<EditPreset[]>('list_presets');
  }

  savePreset(name: string, ops: readonly EditOpTemplate[]): Promise<EditPreset> {
    return call<EditPreset>('save_preset', { name, ops });
  }

  deletePreset(slug: string): Promise<void> {
    return call<void>('delete_preset', { slug });
  }

  listExportProfiles(): Promise<ExportProfile[]> {
    return call<ExportProfile[]>('list_export_profiles');
  }

  saveExportProfile(request: SaveExportProfileRequest): Promise<ExportProfile> {
    return call<ExportProfile>('save_export_profile', { request });
  }

  deleteExportProfile(slug: string): Promise<void> {
    return call<void>('delete_export_profile', { slug });
  }

  listProofingPicks(): Promise<ProofingGalleryPicks[]> {
    return call<ProofingGalleryPicks[]>('list_proofing_picks');
  }

  pickExportFolder(defaultPath?: string | null): Promise<string | null> {
    return call<string | null>('pick_export_folder', { defaultPath: defaultPath ?? null });
  }

  exportPhotos(
    request: ExportRequest,
    options: StreamOptions<ExportEvent>,
  ): Promise<ExportStarted> {
    return callStream<ExportStarted, ExportEvent>('export_photos', { request }, options);
  }

  exportDownloadUrl(token: string): string {
    return `export/${encodeURIComponent(token)}`;
  }
}
