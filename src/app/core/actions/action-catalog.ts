/**
 * Every function of the app as an action (A33): id, text, context. Shortcuts are in the keymaps
 * (`keymap.*.json`), handlers are registered by the views (`ActionService`); menus, palette and
 * the list of shortcuts are built from this file. From comic-commander-tauri.
 */
import { fileManager } from '../i18n/file-manager';
import { translatable } from '../i18n/i18n';
import { ACTION_LABELS_DE } from './action-catalog.de';

/** Order of preference: `viewer` › `tree` › `grid` › `global`; a dialog owns all keys. */
export type ActionContext = 'global' | 'tree' | 'grid' | 'viewer';
export const CONTEXTS: readonly ActionContext[] = ['global', 'tree', 'grid', 'viewer'];

/** Headings of the list of shortcuts, in this order. */
export const ACTION_GROUPS = [
  'folders',
  'view',
  'photos',
  'tagging',
  'photo',
  'tree',
  'viewer',
  'editor',
  'app',
] as const;
export type ActionGroup = (typeof ACTION_GROUPS)[number];

export interface ActionDef {
  readonly id: string;
  /** In the language of the UI (a getter – read it where it is shown, do not keep it). */
  readonly label: string;
  readonly context: ActionContext;
  readonly group: ActionGroup;
  /** Held key repeats the action (cursor, zoom); else once per press. */
  readonly repeat?: boolean;
  /** Shown in the command palette (cursor moves are not). */
  readonly palette?: boolean;
  /**
   * Keys the table handles itself (A29): shown in the list of shortcuts, never bound in a keymap
   * – `keymap.spec.ts` checks that.
   */
  readonly builtin?: readonly string[];
}

type Extra = Partial<Pick<ActionDef, 'repeat' | 'palette' | 'builtin'>>;

/** The English labels by action id, filled while the catalog below is built. */
const LABELS_EN: Record<string, string> = {};

const make =
  (context: ActionContext, group: ActionGroup) =>
  (id: string, label: string, extra: Extra = {}): ActionDef => {
    LABELS_EN[id] = label;
    return {
      id,
      context,
      group,
      ...extra,
      get label() {
        return ACTION_TEXTS[id] ?? label;
      },
    };
  };

const app = make('global', 'app');
const folders = make('global', 'folders');
const view = make('global', 'view');
const photos = make('global', 'photos');
const tagging = make('global', 'tagging');
const photo = make('global', 'photo');
const grid = make('grid', 'photos');
const tree = make('tree', 'tree');
const viewer = make('viewer', 'viewer');
const editorGlobal = make('global', 'editor');
const editor = make('viewer', 'editor');
const quiet = { palette: false };
const move = { repeat: true, palette: false };

export const ACTIONS: readonly ActionDef[] = [
  // folders
  folders('folder.pick', 'Open folder…'),
  folders('folder.up', 'Up one folder'),
  folders('folder.back', 'Back'),
  folders('folder.forward', 'Forward'),
  folders('folder.toggleRecursive', 'Include subfolders'),
  folders('folder.rescan', 'Read folder again'),
  // view
  view('view.grid', 'Grid'),
  view('view.loupe', 'Large view'),
  view('view.fullscreen', 'Full screen'),
  view('view.focusMode', 'Hide all panels'),
  view('view.sidebar', 'Folder sidebar'),
  view('view.inspector', 'Photo info'),
  view('view.tileLarger', 'Larger tiles', { repeat: true }),
  view('view.tileSmaller', 'Smaller tiles', { repeat: true }),
  view('view.tileReset', 'Default tile size'),
  view('view.justified', 'Justified rows'),
  view('view.fit', 'Tiles: fit or fill'),
  view('view.names', 'File names'),
  view('view.badges', 'Format badges'),
  view('grid.stackVariants', 'Stack variants'),
  view('view.folders', 'Subfolder tiles'),
  // which photos, in which order
  photos('photos.filter', 'Search'),
  photos('photos.sort.name', 'Sort by name'),
  photos('photos.sort.taken', 'Sort by date taken'),
  photos('photos.sort.modified', 'Sort by date modified'),
  photos('photos.sort.size', 'Sort by file size'),
  photos('photos.sort.rating', 'Sort by rating'),
  photos('photos.sort.desc', 'Descending order'),
  photos('photos.format.all', 'Show all formats'),
  photos('photos.format.jpeg', 'Show JPEG only'),
  photos('photos.format.raw', 'Show RAW only'),
  photos('photos.format.other', 'Show other formats only'),
  photos('photos.analyzeEyes', 'Check eye sharpness & blinks'),
  photos('photos.compareSelected', 'Compare photos (2–4)'),
  // tagging (E21, E22)
  tagging('tag.rating.0', 'Clear rating'),
  tagging('tag.rating.1', 'Rate 1 star'),
  tagging('tag.rating.2', 'Rate 2 stars'),
  tagging('tag.rating.3', 'Rate 3 stars'),
  tagging('tag.rating.4', 'Rate 4 stars'),
  tagging('tag.rating.5', 'Rate 5 stars'),
  tagging('tag.color.red', 'Toggle red label'),
  tagging('tag.color.yellow', 'Toggle yellow label'),
  tagging('tag.color.green', 'Toggle green label'),
  tagging('tag.color.blue', 'Toggle blue label'),
  tagging('tag.rejected', 'Toggle rejected'),
  tagging('tag.rating.0.advance', 'Clear rating and next', quiet),
  tagging('tag.rating.1.advance', 'Rate 1 star and next', quiet),
  tagging('tag.rating.2.advance', 'Rate 2 stars and next', quiet),
  tagging('tag.rating.3.advance', 'Rate 3 stars and next', quiet),
  tagging('tag.rating.4.advance', 'Rate 4 stars and next', quiet),
  tagging('tag.rating.5.advance', 'Rate 5 stars and next', quiet),
  tagging('tag.color.red.advance', 'Toggle red label and next', quiet),
  tagging('tag.color.yellow.advance', 'Toggle yellow label and next', quiet),
  tagging('tag.color.green.advance', 'Toggle green label and next', quiet),
  tagging('tag.color.blue.advance', 'Toggle blue label and next', quiet),
  tagging('tag.rejected.advance', 'Toggle rejected and next', quiet),
  // the grid: keys of the table (A29)
  grid('grid.move', 'Move between photos', {
    ...quiet,
    builtin: ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'],
  }),
  grid('grid.ends', 'First or last photo', { ...quiet, builtin: ['Home', 'End'] }),
  grid('grid.pages', 'One page up or down', { ...quiet, builtin: ['PageUp', 'PageDown'] }),
  grid('grid.open', 'Open photo or folder', { ...quiet, builtin: ['Enter', 'Space'] }),
  grid('grid.menu', 'Context menu', quiet),
  grid('photos.selectAll', 'Select all photos'),
  grid('photos.clearSelection', 'Clear selection'),
  grid('photos.toggleSelect', 'Toggle photo selection', quiet),
  grid('grid.compareSelected', 'Compare selected photos', quiet),
  // the photo with the focus; also in the large view
  photo('photo.createVariant', 'New development (variant)'),
  photo('photo.duplicateVariant', 'Duplicate development'),
  photo('photo.renameVariant', 'Rename variant…'),
  photo('photo.deleteVariant', 'Delete variant…'),
  photo('editor.copyOps', 'Copy edits'),
  photo('editor.pasteOps', 'Paste edits…'),
  photo('editor.savePreset', 'Save preset…'),
  photo('editor.applyPreset', 'Presets…'),
  photo('editor.setSeriesReference', 'Set as series look reference'),
  photo('editor.matchSeriesLook', 'Match exposure & skin to reference'),
  photo('photo.export', 'Export photos…'),
  photo('photo.download', 'Download original'),
  photo('photo.reveal', revealText()),
  photo('photo.openExternal', 'Open with default app'),
  photo('photo.copyPath', 'Copy path'),
  // folder tree (APG tree view)
  tree('tree.up', 'Previous folder', move),
  tree('tree.down', 'Next folder', move),
  tree('tree.collapse', 'Collapse, or go to the parent', move),
  tree('tree.expand', 'Expand, or go to the first subfolder', move),
  tree('tree.first', 'First folder', quiet),
  tree('tree.last', 'Last folder', quiet),
  tree('tree.open', 'Show the photos of the folder', quiet),
  tree('tree.menu', 'Context menu', quiet),
  // large view
  viewer('viewer.right', 'Next photo, or move right when zoomed in', move),
  viewer('viewer.left', 'Previous photo, or move left when zoomed in', move),
  viewer('viewer.down', 'Next photo, or move down when zoomed in', move),
  viewer('viewer.up', 'Previous photo, or move up when zoomed in', move),
  viewer('viewer.next', 'Next photo', { repeat: true }),
  viewer('viewer.prev', 'Previous photo', { repeat: true }),
  viewer('viewer.first', 'First photo'),
  viewer('viewer.last', 'Last photo'),
  viewer('viewer.panLeft', 'Move left', move),
  viewer('viewer.panRight', 'Move right', move),
  viewer('viewer.panUp', 'Move up', move),
  viewer('viewer.panDown', 'Move down', move),
  viewer('viewer.toggleActual', '100 % or fit'),
  viewer('viewer.zoomNextEye', 'Zoom to next eye (100 %)'),
  viewer('viewer.toggleFaceFollow', 'Follow face when paging'),
  viewer('viewer.fit', 'Fit to window'),
  viewer('viewer.zoomIn', 'Zoom in', { repeat: true }),
  viewer('viewer.zoomOut', 'Zoom out', { repeat: true }),
  viewer('viewer.rotateLeft', 'Rotate view left'),
  viewer('viewer.rotateRight', 'Rotate view right'),
  viewer('viewer.toolbar', 'Always show toolbar'),
  viewer('viewer.filmstrip', 'Filmstrip'),
  viewer('viewer.space', 'Slide show or next photo (see settings)', quiet),
  viewer('viewer.slideshow', 'Slide show'),
  viewer('viewer.menu', 'Context menu', quiet),
  viewer('viewer.close', 'Back to the grid'),
  // editor (E28–E31, E35–E38, E43, E45, E46)
  editorGlobal('editor.toggle', 'Edit photo'),
  editor('editor.portrait', 'Portrait studio'),
  editor('editor.autoHeadshot', 'Auto headshot framing'),
  editor('editor.colorGrading', 'Color grading'),
  editor('editor.crop', 'Crop & straighten'),
  editor('editor.spotHeal', 'Spot heal (remove blemishes)'),
  editor('editor.spotPins', 'Toggle spot pins'),
  editor('editor.lineHeal', 'Hair & line heal'),
  editor('editor.masks', 'Masks'),
  editor('editor.maskOverlay', 'Toggle mask overlay'),
  editor('editor.maskOverlayStyle', 'Cycle mask overlay color'),
  editor('editor.brushSmaller', 'Smaller mask brush', { repeat: true }),
  editor('editor.brushLarger', 'Larger mask brush', { repeat: true }),
  editor('editor.compare', 'Compare before / after'),
  editor('editor.compareSplit', 'Split before / after comparison'),
  editor('editor.undo', 'Undo edit'),
  editor('editor.redo', 'Redo edit'),
  editor('editor.reset', 'Reset all edits'),
  // app
  app('app.palette', 'Command palette…', quiet),
  app('app.shortcuts', 'Keyboard shortcuts…'),
  app('app.settings', 'Settings…'),
  app('app.exportSettings', 'Export settings…'),
  app('app.importSettings', 'Import settings…'),
  app('app.about', 'About Photo Commander'),
  app('app.escape', 'Close, step by step', quiet),
  app('app.focusMenu', 'Menu bar', quiet),
  app('app.quit', 'Quit'),
];

export const ACTION_LABELS_EN: Readonly<Record<string, string>> = LABELS_EN;
const ACTION_TEXTS: Readonly<Record<string, string>> = translatable('actions', LABELS_EN, {
  de: ACTION_LABELS_DE,
});

const BY_ID = new Map(ACTIONS.map((a) => [a.id, a] as const));

export function actionDef(id: string): ActionDef | undefined {
  return BY_ID.get(id);
}

function revealText(): string {
  switch (fileManager()) {
    case 'finder':
      return 'Show in Finder';
    case 'explorer':
      return 'Show in Explorer';
    default:
      return 'Show in file manager';
  }
}
