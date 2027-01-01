import type { PhotoEntry } from '../../core/photos/photos.models';

/** Stack badge metadata for a photo group with at least two visible items (E25). */
export interface StackInfo {
  /** Total visible items belonging to this `sourceId` (≥ 2). */
  readonly total: number;
  /** Additional items besides the lead item (`total - 1`, ≥ 1). */
  readonly extra: number;
  /** Whether the stack is currently expanded in the grid. */
  readonly expanded: boolean;
}

export interface StackedPhotos {
  /** Photos to show in the grid (collapsed stacks reduced to their lead item). */
  readonly photos: readonly PhotoEntry[];
  /** Stack metadata keyed by the lead item's `id`. */
  readonly stacks: ReadonlyMap<string, StackInfo>;
  /** Stack metadata keyed by `sourceId` (so any item in an expanded stack knows its stack state). */
  readonly bySource: ReadonlyMap<string, StackInfo>;
}

const EMPTY_STACKS: ReadonlyMap<string, StackInfo> = new Map();

/**
 * Groups items sharing the same `sourceId` into stacks (E25).
 *
 * - Groups with fewer than 2 visible items (e.g. a solo original, or a filter that matches only
 *   one variant) stay single tiles with no stack badge.
 * - Collapsed groups (>= 2 items, not in `expandedSources`) show only their lead item (the base
 *   original if present, else the first visible variant) with `StackInfo { expanded: false }`.
 * - Expanded groups (in `expandedSources`) show every item of that `sourceId`, marking the lead
 *   item with `StackInfo { expanded: true }` so the user can collapse it again.
 */
export function stackVariants(
  photos: readonly PhotoEntry[],
  expandedSources: ReadonlySet<string>,
): StackedPhotos {
  if (photos.length < 2) {
    return { photos, stacks: EMPTY_STACKS, bySource: EMPTY_STACKS };
  }

  const groups = new Map<string, { total: number; lead: PhotoEntry }>();
  let anyStack = false;
  for (const photo of photos) {
    const existing = groups.get(photo.sourceId);
    if (!existing) {
      groups.set(photo.sourceId, { total: 1, lead: photo });
    } else {
      existing.total++;
      anyStack = true;
      // Prefer the base original as lead if it appears after a variant.
      if (photo.variant === null && existing.lead.variant !== null) {
        existing.lead = photo;
      }
    }
  }

  if (!anyStack) {
    return { photos, stacks: EMPTY_STACKS, bySource: EMPTY_STACKS };
  }

  const out: PhotoEntry[] = [];
  const stacks = new Map<string, StackInfo>();
  const bySource = new Map<string, StackInfo>();

  for (const photo of photos) {
    const group = groups.get(photo.sourceId)!;
    if (group.total < 2) {
      out.push(photo);
      continue;
    }
    const expanded = expandedSources.has(photo.sourceId);
    if (photo.id === group.lead.id) {
      const info: StackInfo = { total: group.total, extra: group.total - 1, expanded };
      stacks.set(photo.id, info);
      bySource.set(photo.sourceId, info);
      out.push(photo);
    } else if (expanded) {
      out.push(photo);
    }
  }

  return { photos: out, stacks, bySource };
}
