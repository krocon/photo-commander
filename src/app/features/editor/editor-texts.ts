import { num, num1 } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import type { KnownOpType } from './action-chain.logic';
import { EDITOR_TEXTS_DE } from './editor-texts.de';

const EN = {
  // Dock tabs
  dockTabsLabel: 'Right panel tabs',
  tabInfo: 'Info',
  tabEdit: 'Edit',
  tabActions: 'Actions',
  tabActionsCount: (n: number) => `Actions (${num(n)})`,

  // Status & header
  readOnlyNotice: 'Read-only mode — edits cannot be saved.',
  saving: 'Saving…',
  saved: 'Saved',
  beforeAfter: 'Before / After',
  splitCompare: 'Split view',
  originalBadge: 'Original',
  editedBadge: 'Edited',
  splitSlider: 'Split comparison divider',
  resetAll: 'Reset all',
  undo: 'Undo',
  redo: 'Redo',
  copyOps: 'Copy edits',
  presets: 'Presets…',
  exportPhoto: 'Export…',
  copiedOps: (n: number) => (n === 1 ? '1 edit copied.' : `${num(n)} edits copied.`),
  noOpsToCopy: 'No active edits to copy.',

  // Collapsible sections
  sectionLight: 'Light',
  sectionColor: 'Color',
  sectionCurves: 'Tone curve',
  sectionGeometry: 'Geometry',
  sectionDetails: 'Details',

  // Slider & control labels
  exposure: 'Exposure',
  brightness: 'Brightness',
  contrast: 'Contrast',
  highlights: 'Highlights',
  shadows: 'Shadows',
  whites: 'Whites',
  blacks: 'Blacks',
  temperature: 'Temperature',
  tint: 'Tint',
  vibrance: 'Vibrance',
  saturation: 'Saturation',
  monochrome: 'Black & White',
  monoRed: 'Red',
  monoGreen: 'Green',
  monoBlue: 'Blue',
  rotateLeft: 'Rotate 90° left',
  rotateRight: 'Rotate 90° right',
  flipHorizontal: 'Flip horizontal',
  flipVertical: 'Flip vertical',
  openCrop: 'Crop & Straighten',
  sharpenAmount: 'Amount',
  sharpenRadius: 'Radius',
  doubleClickReset: 'Double-click to reset',

  // Curves widget
  curvesLabel: 'Tone curve editor',
  curvesChannelLabel: 'Curve channel',
  channelMaster: 'RGB',
  channelRed: 'R',
  channelGreen: 'G',
  channelBlue: 'B',
  channelMasterName: 'RGB combined',
  channelRedName: 'Red channel',
  channelGreenName: 'Green channel',
  channelBlueName: 'Blue channel',
  resetChannel: 'Reset curve',
  curveHint: 'Click to add, drag to adjust, double-click or Backspace to remove.',
  curvePoint: (index: number, xPct: number, yPct: number) =>
    `Curve point ${index}: input ${xPct} %, output ${yPct} %`,

  // Crop overlay
  cropRegion: 'Crop and straighten',
  cropFrame: 'Crop frame',
  cropAspect: 'Aspect ratio',
  aspectFree: 'Free',
  aspectOriginal: 'Original',
  straighten: 'Straighten',
  cropApply: 'Apply',
  cropCancel: 'Cancel',
  cropReset: 'Reset',
  cropHandleNw: 'Top-left corner',
  cropHandleN: 'Top edge',
  cropHandleNe: 'Top-right corner',
  cropHandleE: 'Right edge',
  cropHandleSe: 'Bottom-right corner',
  cropHandleS: 'Bottom edge',
  cropHandleSw: 'Bottom-left corner',
  cropHandleW: 'Left edge',

  // Action chain
  chainLabel: 'Edit action chain',
  chainEmpty: 'No edits yet. Adjust a control in Edit or add a step below.',
  enableStep: 'Enable step',
  disableStep: 'Disable step',
  moveUp: 'Move step up',
  moveDown: 'Move step down',
  deleteStep: 'Delete step',
  addStep: 'Add step',
  addStepLabel: 'Add edit step',
  unknownOp: 'Unknown action (preserved)',
  dragHandle: 'Drag to reorder',

  // Op names & summaries
  opNames: {
    whiteBalance: 'White balance',
    exposure: 'Exposure',
    brightness: 'Brightness',
    contrast: 'Contrast',
    highlights: 'Highlights',
    shadows: 'Shadows',
    whites: 'Whites',
    blacks: 'Blacks',
    curves: 'Curves',
    saturation: 'Saturation',
    vibrance: 'Vibrance',
    monochrome: 'Black & White',
    rotate: 'Rotate',
    flip: 'Flip',
    crop: 'Crop',
    sharpen: 'Sharpen',
  } satisfies Record<KnownOpType, string>,

  evValue: (v: number) => `${v > 0 ? '+' : ''}${num1(v)} EV`,
  signedInt: (v: number) => `${v > 0 ? '+' : ''}${Math.round(v)}`,
  degValue: (v: number) => `${v > 0 ? '+' : ''}${num1(v)}°`,
  rotateDeg: (deg: number) => `${deg}°`,
  radiusPx: (r: number) => `${num1(r)} px`,
  pointsCount: (n: number) => (n === 1 ? '1 pt' : `${n} pts`),
  flipH: 'Horizontal',
  flipV: 'Vertical',
  flipBoth: 'H + V',
  bwSummary: (r: number, g: number, b: number) =>
    `R ${Math.round(r * 100)} · G ${Math.round(g * 100)} · B ${Math.round(b * 100)}`,
  wbSummary: (temp: number, tint: number) =>
    `T ${temp > 0 ? '+' : ''}${Math.round(temp)} · Tint ${tint > 0 ? '+' : ''}${Math.round(tint)}`,
  sharpenSummary: (amount: number, radius: number) => `${Math.round(amount)} · ${num1(radius)} px`,
} as const;

export type EditorTextsEn = typeof EN;
export const EDITOR_TEXTS = translatable('editor', EN, { de: EDITOR_TEXTS_DE });
