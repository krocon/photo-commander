import { num } from '../i18n/format';
import { translatable } from '../i18n/i18n';
import type { ColorLabel, Rating } from './sidecar.models';
import { SIDECAR_TEXTS_DE } from './sidecar-texts.de';

const EN = {
  tagging: 'Rating and labels',
  rating: 'Rating',
  colorLabel: 'Colour label',
  rejected: 'Rejected',
  unrated: 'Unrated',
  noColor: 'No colour',
  clearRating: 'Clear rating',
  colors: {
    red: 'Red',
    yellow: 'Yellow',
    green: 'Green',
    blue: 'Blue',
  } satisfies Record<ColorLabel, string>,
  stars: (n: Rating) => (n === 0 ? 'Unrated' : n === 1 ? '1 star' : `${n} stars`),
  rateStar: (n: number) => (n === 1 ? 'Rate 1 star' : `Rate ${n} stars`),
  toggleColor: (color: string) => `Colour: ${color}`,
  toggleRejected: 'Mark as rejected',
  ratingFilterAll: 'All ratings',
  ratingFilterUnrated: 'Unrated',
  ratingFilterMin: (n: number) => (n === 5 ? '5 ★' : `≥ ${n} ★`),
  ratingFilterLabel: (value: string) => `Rating: ${value}`,
  ratingShortMin: (n: number) => (n === 5 ? '5★' : `≥${n}★`),
  ratingShortUnrated: '0★',
  colorFilterGroup: 'Filter by colour',
  colorFilter: (color: string) => `Filter: ${color}`,
  rejectedFilterLabel: (value: string) => `Rejected: ${value}`,
  rejectedFilters: {
    all: 'All',
    hide: 'Hide rejected',
    only: 'Only rejected',
  },
  rejectedShort: {
    hide: 'No ✕',
    only: '✕',
  },
  // Batch tagging notices
  batchRated: (count: number, rating: Rating) =>
    rating === 0
      ? `Cleared rating for ${num(count)} photos.`
      : rating === 1
        ? `${num(count)} photos rated 1 star.`
        : `${num(count)} photos rated ${rating} stars.`,
  batchColor: (count: number, color: string) => `${num(count)} photos labelled ${color}.`,
  batchColorCleared: (count: number) => `Cleared colour label for ${num(count)} photos.`,
  batchRejected: (count: number) => `${num(count)} photos marked as rejected.`,
  batchUnrejected: (count: number) => `Removed rejected mark from ${num(count)} photos.`,
  // Variants & stacking (E24, E25)
  variantBadge: (variant: string) => `Variant ${variant}`,
  variantShort: (variant: string) => `v${variant}`,
  variantBase: (name: string) => `Base: ${name}`,
  expandStack: 'Expand stack',
  collapseStack: 'Collapse stack',
  variantCreated: (variant: string) => `Variant ${variant} created.`,
  variantRenamed: 'Variant renamed.',
  variantDeleted: 'Variant deleted.',
  rename: 'Rename',
  renameVariant: 'Rename variant',
  renameVariantTitle: 'Rename variant',
  variantLabelField: 'Variant name',
  variantLabelPlaceholder: 'e.g. B&W 16:9',
  variantLabelHint: 'Optional name (up to 80 characters). Leave empty to show the variant number.',
  save: 'Save',
  cancel: 'Cancel',
  deleteVariantTitle: 'Delete variant',
  deleteVariantQuestion: (variant: string, name: string) => `Delete variant ${variant} of ${name}?`,
  deleteVariantQuestionNamed: (variant: string, label: string, name: string) =>
    `Delete variant ${variant} (“${label}”) of ${name}?`,
  deleteVariantReassurance:
    'Only the sidecar file will be deleted. The original photo remains untouched.',
  deleteVariantConfirm: 'Delete variant',
} as const;

export type SidecarTextsEn = typeof EN;
export const SIDECAR_TEXTS = translatable('sidecar', EN, { de: SIDECAR_TEXTS_DE });
