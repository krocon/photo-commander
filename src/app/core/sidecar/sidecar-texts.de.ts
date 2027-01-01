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
};
