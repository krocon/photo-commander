import { num } from '../i18n/format';
import type { Translation } from '../i18n/i18n';
import type { SidecarTextsEn } from './sidecar-texts';

export const SIDECAR_TEXTS_DE: Translation<SidecarTextsEn> = {
  tagging: 'Bewertung & Markierung',
  rating: 'Bewertung',
  colorLabel: 'Farblabel',
  rejected: 'Abgelehnt',
  unrated: 'Unbewertet',
  noColor: 'Keine Farbe',
  clearRating: 'Bewertung entfernen',
  colors: {
    red: 'Rot',
    yellow: 'Gelb',
    green: 'Grün',
    blue: 'Blau',
  },
  stars: (n) => (n === 0 ? 'Unbewertet' : n === 1 ? '1 Stern' : `${n} Sterne`),
  rateStar: (n) => (n === 1 ? '1 Stern vergeben' : `${n} Sterne vergeben`),
  toggleColor: (color) => `Farbe: ${color}`,
  toggleRejected: 'Zum Löschen markieren',
  ratingFilterAll: 'Alle Bewertungen',
  ratingFilterUnrated: 'Unbewertet',
  ratingFilterMin: (n) => (n === 5 ? '5 ★' : `≥ ${n} ★`),
  ratingFilterLabel: (value) => `Bewertung: ${value}`,
  ratingShortMin: (n) => (n === 5 ? '5★' : `≥${n}★`),
  ratingShortUnrated: '0★',
  colorFilterGroup: 'Nach Farbe filtern',
  colorFilter: (color) => `Filter: ${color}`,
  rejectedFilterLabel: (value) => `Abgelehnt: ${value}`,
  rejectedFilters: {
    all: 'Alle',
    hide: 'Ohne Abgelehnte',
    only: 'Nur Abgelehnte',
  },
  rejectedShort: {
    hide: 'Ohne ✕',
    only: '✕',
  },
  batchRated: (count, rating) =>
    rating === 0
      ? `Bewertung für ${num(count)} Fotos entfernt.`
      : rating === 1
        ? `${num(count)} Fotos mit 1 Stern bewertet.`
        : `${num(count)} Fotos mit ${rating} Sternen bewertet.`,
  batchColor: (count, color) => `${num(count)} Fotos mit Farbe ${color} markiert.`,
  batchColorCleared: (count) => `Farblabel für ${num(count)} Fotos entfernt.`,
  batchRejected: (count) => `${num(count)} Fotos zum Löschen markiert.`,
  batchUnrejected: (count) => `Löschmarkierung für ${num(count)} Fotos entfernt.`,
  variantBadge: (variant) => `Variante ${variant}`,
  variantShort: (variant) => `v${variant}`,
  variantBase: (name) => `Basis: ${name}`,
  expandStack: 'Stapel aufklappen',
  collapseStack: 'Stapel zuklappen',
  variantCreated: (variant) => `Variante ${variant} angelegt.`,
  variantRenamed: 'Variante umbenannt.',
  variantDeleted: 'Variante gelöscht.',
  rename: 'Umbenennen',
  renameVariant: 'Variante umbenennen',
  renameVariantTitle: 'Variante umbenennen',
  variantLabelField: 'Name der Variante',
  variantLabelPlaceholder: 'z. B. S/W 16:9',
  variantLabelHint:
    'Optionaler Name (bis zu 80 Zeichen). Leer lassen, um die Varianten-Nummer zu zeigen.',
  save: 'Speichern',
  cancel: 'Abbrechen',
  deleteVariantTitle: 'Variante löschen',
  deleteVariantQuestion: (variant, name) => `Variante ${variant} von ${name} löschen?`,
  deleteVariantQuestionNamed: (variant, label, name) =>
    `Variante ${variant} („${label}“) von ${name} löschen?`,
  deleteVariantReassurance: 'Nur die Seitendatei wird gelöscht, das Original bleibt erhalten.',
  deleteVariantConfirm: 'Variante löschen',
};
