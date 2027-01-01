import type { Host } from '../../core/backend/host';

export type EscStep =
  | 'lineHeal'
  | 'spotHeal'
  | 'maskTool'
  | 'crop'
  | 'compare'
  | 'fit'
  | 'fullscreen'
  | 'viewer'
  | 'overlay'
  | 'focusMode'
  | 'clearSelection'
  | 'filter';

export interface EscState {
  readonly host: Host;
  readonly viewer: boolean;
  /** Side-by-side comparison overlay (2–4 photos) is open: closes before viewer (`E48`, `E56`). */
  readonly compare?: boolean;
  /** Interactive hair/line-heal tool is active: `Esc` exits it first (`E50`, `E56`). */
  readonly lineHeal?: boolean;
  /** Interactive spot-heal tool is active: `Esc` exits it first (`E46`). */
  readonly spotHeal?: boolean;
  /** Interactive mask tool (seed/brush/radial/linear) is active: `Esc` exits it first (`E38`). */
  readonly maskTool?: boolean;
  /** Crop overlay is active in the editor: `Esc` cancels crop before zoom/viewer (`E31`). */
  readonly crop?: boolean;
  readonly zoomed: boolean;
  readonly fullscreen: boolean;
  /** A panel lies over the grid (narrow window). */
  readonly overlay: boolean;
  readonly focusMode: boolean;
  readonly hasSelection: boolean;
  readonly filtered: boolean;
}

/**
 * What `Esc` does now, one step per press; `null` = nothing is left. A dialog closes itself before
 * the key gets here. A browser ends its full screen before the page sees the key (E8), so there
 * the full screen goes before the zoom – also when it is started by a click and the key arrives.
 */
export function escStep(s: EscState): EscStep | null {
  if (s.viewer && !s.compare && s.lineHeal) return 'lineHeal';
  if (s.viewer && !s.compare && s.spotHeal) return 'spotHeal';
  if (s.viewer && !s.compare && s.maskTool) return 'maskTool';
  if (s.viewer && !s.compare && s.crop) return 'crop';
  if (s.overlay) return 'overlay';
  if (s.host === 'web' && s.fullscreen) return 'fullscreen';
  if (s.compare) return 'compare';
  if (s.viewer && s.zoomed) return 'fit';
  if (s.fullscreen) return 'fullscreen';
  if (s.viewer) return 'viewer';
  if (s.focusMode) return 'focusMode';
  if (s.hasSelection) return 'clearSelection';
  return s.filtered ? 'filter' : null;
}
