import { num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import type {
  BatchOpMode,
  ConflictPolicy,
  ExportColorSpace,
  ExportFormat,
  WatermarkPosition,
} from '../../core/sidecar/sidecar.models';
import { EXPORT_TEXTS_DE } from './export-texts.de';

const EN = {
  // Common actions & banners
  cancel: 'Cancel',
  close: 'Close',
  save: 'Save',
  delete: 'Delete',
  readOnlyNotice: 'Read-only mode — changes cannot be saved.',

  // Toast notices
  copiedOps: (count: number) => (count === 1 ? 'Copied 1 edit.' : `Copied ${num(count)} edits.`),
  noOpsToCopy: 'This photo has no edits to copy.',
  appliedBatch: (count: number) =>
    count === 1 ? 'Applied edits to 1 photo.' : `Applied edits to ${num(count)} photos.`,
  presetSaved: (name: string) => `Preset “${name}” saved.`,
  presetDeleted: (name: string) => `Preset “${name}” deleted.`,
  presetApplied: (name: string, count: number) =>
    count === 1 ? `Applied “${name}” to 1 photo.` : `Applied “${name}” to ${num(count)} photos.`,
  exportSummary: (written: number, skipped: number, failed: number) => {
    const parts = [written === 1 ? '1 exported' : `${num(written)} exported`];
    if (skipped > 0) parts.push(`${num(skipped)} skipped`);
    if (failed > 0) parts.push(`${num(failed)} failed`);
    return parts.join(' · ');
  },

  // Batch apply modes
  modeLegend: 'Apply mode',
  modes: {
    replaceTypes: 'Replace matching adjustment types',
    append: 'Append to existing action chain',
    replaceAll: 'Replace all edits',
  } satisfies Record<BatchOpMode, string>,
  modeHints: {
    replaceTypes: 'Updates existing steps of the same type and keeps other edits.',
    append: 'Adds selected steps after each photo’s existing edits.',
    replaceAll: 'Clears existing edits on target photos before applying.',
  } satisfies Record<BatchOpMode, string>,

  // Batch develop dialog
  batchTitle: 'Paste edits',
  batchSource: (name: string) => `From ${name}`,
  batchTargetCount: (count: number) =>
    count === 1 ? 'Apply edits to 1 photo' : `Apply edits to ${num(count)} photos`,
  batchEmpty: 'No edits in the clipboard yet. Copy edits from a photo first.',
  batchOpsLegend: 'Adjustments to apply',
  batchAdjustmentsGroup: 'Light, color & details',
  batchGeometryGroup: 'Geometry (unchecked by default)',
  selectAll: 'Select all',
  deselectAll: 'Deselect all',
  batchApply: (count: number) =>
    count === 1 ? 'Apply to 1 photo' : `Apply to ${num(count)} photos`,
  applying: 'Applying…',

  // Presets dialog
  presetsTitle: 'Presets',
  presetsSaveHeading: 'Save current photo’s edits as preset',
  presetsNameLabel: 'Preset name',
  presetsNamePlaceholder: 'e.g. Warm Sunset',
  presetsSaveAction: 'Save preset',
  presetsSaving: 'Saving…',
  presetsNoCurrentOps: 'The current photo has no active edits to save.',
  presetsCurrentOpsCount: (count: number) =>
    count === 1 ? '1 active edit will be saved.' : `${num(count)} active edits will be saved.`,
  presetsListHeading: 'Saved presets',
  presetsLoading: 'Loading presets…',
  presetsEmpty: 'No saved presets yet.',
  presetsOpCount: (count: number) => (count === 1 ? '1 step' : `${num(count)} steps`),
  presetsApplyTo: (count: number) =>
    count === 1 ? 'Apply to 1 photo' : `Apply to ${num(count)} photos`,
  presetsDeleteLabel: (name: string) => `Delete preset ${name}`,

  // Export dialog
  exportTitle: 'Export photos',
  exportSummaryCount: (effective: number, selected: number, excluded: number) =>
    excluded > 0
      ? `${num(effective)} of ${num(selected)} selected photos (${num(excluded)} rejected excluded)`
      : selected === 1
        ? '1 photo selected'
        : `${num(selected)} photos selected`,
  exportNoTargets: 'No photos selected to export.',
  exportExcludeRejected: 'Exclude rejected photos',
  exportFormatLegend: 'Format & quality',
  exportFormatLabel: 'Format',
  formats: {
    jpeg: 'JPEG',
    png: 'PNG',
    webp: 'WebP',
    tiff: 'TIFF',
  } satisfies Record<ExportFormat, string>,
  exportQualityLabel: 'Quality',
  exportQualityValue: (quality: number) => `${num(quality)} %`,
  exportBitDepthLegend: 'Bit depth',
  exportBitDepth8: '8-bit',
  exportBitDepth16: '16-bit',
  exportSizeLabel: 'Long edge',
  exportSizeOriginal: 'Original size',
  exportSizePx: (px: number) => `${num(px)} px`,
  exportSizeCustom: 'Custom…',
  exportSizeCustomLabel: 'Maximum pixels',
  exportSizeCustomHint: '64 to 16,384 px',
  exportSizeCustomInvalid: 'Enter a pixel size between 64 and 16,384.',
  exportColorSpaceLabel: 'Color space',
  colorSpaces: {
    srgb: 'sRGB',
    displayP3: 'Display P3',
    original: 'Original',
  } satisfies Record<ExportColorSpace, string>,
  exportKeepExif: 'Keep EXIF camera metadata',
  exportProfilesLegend: 'Export profile',
  exportProfileSelectLabel: 'Profile',
  exportProfileCustom: 'Custom settings',
  exportProfileBuiltinTag: 'Built-in',
  exportProfileSaveLabel: 'Profile name',
  exportProfileSavePlaceholder: 'e.g. Client Web 2048',
  exportProfileSaveAction: 'Save profile',
  exportProfileDeleteAction: 'Delete profile',
  exportProfileSaved: (name: string) => `Export profile “${name}” saved.`,
  exportProfileDeleted: (name: string) => `Export profile “${name}” deleted.`,
  exportOutputSharpenLabel: 'Output sharpen',
  exportOutputSharpenValue: (amount: number) => (amount <= 0 ? 'Off' : `${num(amount)} %`),
  exportWatermarkLegend: 'Watermark',
  exportWatermarkEnable: 'Add text watermark',
  exportWatermarkTextLabel: 'Watermark text',
  exportWatermarkTextPlaceholder: '© Studio Name',
  exportWatermarkTextInvalid: 'Enter 1 to 80 printable characters.',
  exportWatermarkPositionLabel: 'Position',
  watermarkPositions: {
    bottomRight: 'Bottom right',
    bottomLeft: 'Bottom left',
    center: 'Center',
    tiled: 'Tiled',
  } satisfies Record<WatermarkPosition, string>,
  exportWatermarkOpacityLabel: 'Opacity',
  exportWatermarkScaleLabel: 'Size',
  exportWatermarkScaleValue: (scale: number) => `${Math.round(scale * 100)} %`,
  exportDestinationLegend: 'Destination',
  exportDestSubfolder: 'Subfolder inside photo folder',
  exportSubfolderLabel: 'Subfolder name',
  exportSubfolderPlaceholder: 'jpg-out',
  exportSubfolderInvalid: 'Enter a folder name without slashes.',
  exportDestFolder: 'Choose folder…',
  exportBrowseFolder: 'Browse…',
  exportNoFolderChosen: 'No folder chosen yet.',
  exportDestDownload: 'Download in browser (file / ZIP)',
  exportDestReadOnlyNote:
    'Read-only mode: exported files are downloaded directly in your browser without writing to the photo folder.',
  exportConflictLegend: 'Existing files',
  conflicts: {
    unique: 'Keep both (add suffix)',
    skip: 'Skip existing',
    overwrite: 'Overwrite existing',
  } satisfies Record<ConflictPolicy, string>,
  exportAction: (count: number) => (count === 1 ? 'Export 1 photo' : `Export ${num(count)} photos`),
  exportProgressLabel: 'Export progress',
  exportStarting: 'Preparing export…',
  exportProgressText: (done: number, total: number, file: string) =>
    file ? `${num(done)} / ${num(total)} · ${file}` : `${num(done)} / ${num(total)}`,
  exportCancelRun: 'Cancel',
  exportCancelled: (written: number) =>
    written === 0
      ? 'Export cancelled.'
      : written === 1
        ? 'Export cancelled (1 file written).'
        : `Export cancelled (${num(written)} files written).`,
  exportCompleteHeading: 'Export complete',
  exportFailedHeading: 'Export failed',
  exportLostConnection: 'Connection to Photo Commander was lost during export.',
  exportDownloadAgain: 'Download again',
  exportDownloadHint:
    'Your download starts automatically. Use the button below if the browser blocked it.',
  exportErrorsHeading: 'Files with errors',
} as const;

export type ExportTextsEn = typeof EN;
export const EXPORT_TEXTS = translatable('export', EN, { de: EXPORT_TEXTS_DE });
