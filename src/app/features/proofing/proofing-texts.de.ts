import { num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { ProofingTextsEn } from './proofing-texts';

export const PROOFING_TEXTS_DE: Translation<ProofingTextsEn> = {
  title: 'Kunden-Auswahl',
  galleryLabel: 'Galerie',
  loading: 'Galerie wird geladen …',
  emptyGalleries: 'Keine Auswahl-Galerien verfügbar.',
  emptyPhotos: 'Keine Fotos für diesen Filter.',
  favoritesCounter: (count) =>
    count === 1 ? '1 Favorit ausgewählt' : `${num(count)} Favoriten ausgewählt`,
  filterAll: 'Alle Fotos',
  filterFavorites: 'Nur Favoriten',
  toggleTheme: 'Helles / dunkles Design umschalten',
  toggleLanguage: 'Sprache wechseln',
  favoriteAdd: 'Als Favorit markieren',
  favoriteRemove: 'Favorit entfernen',
  openPreview: (name) => `Vorschau von ${name} öffnen`,
  closePreview: 'Vorschau schließen',
  prevPhoto: 'Vorheriges Foto',
  nextPhoto: 'Nächstes Foto',
  ratingLabel: 'Bewertung',
  ratingStar: (n) => (n === 1 ? '1 Stern' : `${num(n)} Sterne`),
  ratingClear: 'Bewertung löschen',
  commentLabel: 'Kommentar für den Fotografen',
  commentPlaceholder: 'Optionale Notiz (z. B. Ausschnitt, Retusche, Druckformat) …',
  commentCounter: (used, max) => `${num(used)} / ${num(max)}`,
  saveNote: 'Notiz speichern',
  saving: 'Wird gespeichert …',
  saved: 'Gespeichert',
  loadError: 'Die Auswahl-Galerie konnte nicht geladen werden.',
  saveError: 'Auswahl konnte nicht gespeichert werden. Bitte erneut versuchen.',
  watermarkedBadge: 'Nur Vorschau',
  hasCommentLabel: 'Mit Kommentar',
};
