import { num } from '../../core/i18n/format';
import type { Translation } from '../../core/i18n/i18n';
import type { ExportTextsEn } from './export-texts';

export const EXPORT_TEXTS_DE: Translation<ExportTextsEn> = {
  cancel: 'Abbrechen',
  close: 'Schließen',
  save: 'Speichern',
  delete: 'Löschen',
  readOnlyNotice: 'Nur-Lese-Modus – Änderungen können nicht gespeichert werden.',

  copiedOps: (count) =>
    count === 1 ? '1 Bearbeitung kopiert.' : `${num(count)} Bearbeitungen kopiert.`,
  noOpsToCopy: 'Dieses Foto hat keine Bearbeitungen zum Kopieren.',
  appliedBatch: (count) =>
    count === 1
      ? 'Bearbeitungen auf 1 Foto angewendet.'
      : `Bearbeitungen auf ${num(count)} Fotos angewendet.`,
  presetSaved: (name) => `Preset „${name}“ gespeichert.`,
  presetDeleted: (name) => `Preset „${name}“ gelöscht.`,
  presetApplied: (name, count) =>
    count === 1
      ? `„${name}“ auf 1 Foto angewendet.`
      : `„${name}“ auf ${num(count)} Fotos angewendet.`,
  exportSummary: (written, skipped, failed) => {
    const parts = [written === 1 ? '1 exportiert' : `${num(written)} exportiert`];
    if (skipped > 0) parts.push(`${num(skipped)} übersprungen`);
    if (failed > 0) parts.push(`${num(failed)} fehlgeschlagen`);
    return parts.join(' · ');
  },

  modeLegend: 'Anwendungsmodus',
  modes: {
    replaceTypes: 'Gleiche Anpassungstypen ersetzen',
    append: 'An bestehende Aktionskette anhängen',
    replaceAll: 'Alle Bearbeitungen ersetzen',
  },
  modeHints: {
    replaceTypes: 'Aktualisiert vorhandene Schritte gleichen Typs und behält andere Bearbeitungen.',
    append: 'Fügt gewählte Schritte nach den bestehenden Bearbeitungen jedes Fotos an.',
    replaceAll: 'Entfernt bestehende Bearbeitungen auf den Zielfotos vor dem Anwenden.',
  },

  batchTitle: 'Bearbeitungen einfügen',
  batchSource: (name) => `Aus ${name}`,
  batchTargetCount: (count) =>
    count === 1
      ? 'Bearbeitungen auf 1 Foto anwenden'
      : `Bearbeitungen auf ${num(count)} Fotos anwenden`,
  batchEmpty:
    'Noch keine Bearbeitungen in der Zwischenablage. Kopiere zuerst Bearbeitungen von einem Foto.',
  batchOpsLegend: 'Anzuwendende Anpassungen',
  batchAdjustmentsGroup: 'Licht, Farbe & Details',
  batchGeometryGroup: 'Geometrie (standardmäßig aus)',
  selectAll: 'Alle auswählen',
  deselectAll: 'Keine auswählen',
  batchApply: (count) => (count === 1 ? 'Auf 1 Foto anwenden' : `Auf ${num(count)} Fotos anwenden`),
  applying: 'Wird angewendet …',

  presetsTitle: 'Presets',
  presetsSaveHeading: 'Bearbeitungen des aktuellen Fotos als Preset speichern',
  presetsNameLabel: 'Name des Presets',
  presetsNamePlaceholder: 'z. B. Warmer Sonnenuntergang',
  presetsSaveAction: 'Preset speichern',
  presetsSaving: 'Wird gespeichert …',
  presetsNoCurrentOps: 'Das aktuelle Foto hat keine aktiven Bearbeitungen zum Speichern.',
  presetsCurrentOpsCount: (count) =>
    count === 1
      ? '1 aktive Bearbeitung wird gespeichert.'
      : `${num(count)} aktive Bearbeitungen werden gespeichert.`,
  presetsListHeading: 'Gespeicherte Presets',
  presetsLoading: 'Presets werden geladen …',
  presetsEmpty: 'Noch keine Presets gespeichert.',
  presetsOpCount: (count) => (count === 1 ? '1 Schritt' : `${num(count)} Schritte`),
  presetsApplyTo: (count) =>
    count === 1 ? 'Auf 1 Foto anwenden' : `Auf ${num(count)} Fotos anwenden`,
  presetsDeleteLabel: (name) => `Preset ${name} löschen`,

  exportTitle: 'Fotos exportieren',
  exportSummaryCount: (effective, selected, excluded) =>
    excluded > 0
      ? `${num(effective)} von ${num(selected)} ausgewählten Fotos (${num(excluded)} abgelehnte ausgeschlossen)`
      : selected === 1
        ? '1 Foto ausgewählt'
        : `${num(selected)} Fotos ausgewählt`,
  exportNoTargets: 'Keine Fotos zum Exportieren ausgewählt.',
  exportExcludeRejected: 'Abgelehnte Fotos ausschließen',
  exportFormatLegend: 'Format & Qualität',
  exportFormatLabel: 'Format',
  formats: {
    jpeg: 'JPEG',
    png: 'PNG',
    webp: 'WebP',
    tiff: 'TIFF',
  },
  exportQualityLabel: 'Qualität',
  exportQualityValue: (quality) => `${num(quality)} %`,
  exportBitDepthLegend: 'Bittiefe',
  exportBitDepth8: '8 Bit',
  exportBitDepth16: '16 Bit',
  exportSizeLabel: 'Lange Kante',
  exportSizeOriginal: 'Originalgröße',
  exportSizePx: (px) => `${num(px)} px`,
  exportSizeCustom: 'Benutzerdefiniert …',
  exportSizeCustomLabel: 'Maximale Pixel',
  exportSizeCustomHint: '64 bis 16.384 px',
  exportSizeCustomInvalid: 'Gib eine Pixelgröße zwischen 64 und 16.384 ein.',
  exportColorSpaceLabel: 'Farbraum',
  colorSpaces: {
    srgb: 'sRGB',
    displayP3: 'Display P3',
    original: 'Original',
  },
  exportKeepExif: 'EXIF-Kameradaten behalten',
  exportProfilesLegend: 'Export-Profil',
  exportProfileSelectLabel: 'Profil',
  exportProfileCustom: 'Benutzerdefiniert',
  exportProfileBuiltinTag: 'Standard',
  exportProfileSaveLabel: 'Profilname',
  exportProfileSavePlaceholder: 'z. B. Kunden-Web 2048',
  exportProfileSaveAction: 'Profil speichern',
  exportProfileDeleteAction: 'Profil löschen',
  exportProfileSaved: (name) => `Export-Profil „${name}“ gespeichert.`,
  exportProfileDeleted: (name) => `Export-Profil „${name}“ gelöscht.`,
  exportOutputSharpenLabel: 'Ausgabeschärfe',
  exportOutputSharpenValue: (amount) => (amount <= 0 ? 'Aus' : `${num(amount)} %`),
  exportWatermarkLegend: 'Wasserzeichen',
  exportWatermarkEnable: 'Text-Wasserzeichen einbrennen',
  exportWatermarkTextLabel: 'Wasserzeichen-Text',
  exportWatermarkTextPlaceholder: '© Studio Name',
  exportWatermarkTextInvalid: 'Gib 1 bis 80 druckbare Zeichen ein.',
  exportWatermarkPositionLabel: 'Position',
  watermarkPositions: {
    bottomRight: 'Unten rechts',
    bottomLeft: 'Unten links',
    center: 'Mitte',
    tiled: 'Gekachelt',
  },
  exportWatermarkOpacityLabel: 'Deckkraft',
  exportWatermarkScaleLabel: 'Größe',
  exportWatermarkScaleValue: (scale) => `${Math.round(scale * 100)} %`,
  exportDestinationLegend: 'Ziel',
  exportDestSubfolder: 'Unterordner im Foto-Ordner',
  exportSubfolderLabel: 'Name des Unterordners',
  exportSubfolderPlaceholder: 'jpg-out',
  exportSubfolderInvalid: 'Gib einen Ordnernamen ohne Schrägstriche ein.',
  exportDestFolder: 'Ordner wählen …',
  exportBrowseFolder: 'Durchsuchen …',
  exportNoFolderChosen: 'Noch kein Ordner gewählt.',
  exportDestDownload: 'Im Browser herunterladen (Datei / ZIP)',
  exportDestReadOnlyNote:
    'Nur-Lese-Modus: Exportierte Dateien werden direkt im Browser heruntergeladen, ohne in den Foto-Ordner zu schreiben.',
  exportConflictLegend: 'Vorhandene Dateien',
  conflicts: {
    unique: 'Beide behalten (Nummer anhängen)',
    skip: 'Vorhandene überspringen',
    overwrite: 'Vorhandene überschreiben',
  },
  exportAction: (count) => (count === 1 ? '1 Foto exportieren' : `${num(count)} Fotos exportieren`),
  exportProgressLabel: 'Export-Fortschritt',
  exportStarting: 'Export wird vorbereitet …',
  exportProgressText: (done, total, file) =>
    file ? `${num(done)} / ${num(total)} · ${file}` : `${num(done)} / ${num(total)}`,
  exportCancelRun: 'Abbrechen',
  exportCancelled: (written) =>
    written === 0
      ? 'Export abgebrochen.'
      : written === 1
        ? 'Export abgebrochen (1 Datei geschrieben).'
        : `Export abgebrochen (${num(written)} Dateien geschrieben).`,
  exportCompleteHeading: 'Export abgeschlossen',
  exportFailedHeading: 'Export fehlgeschlagen',
  exportLostConnection: 'Die Verbindung zu Photo Commander ging beim Export verloren.',
  exportDownloadAgain: 'Erneut herunterladen',
  exportDownloadHint:
    'Der Download startet automatisch. Nutze die Schaltfläche unten, falls der Browser ihn blockiert hat.',
  exportErrorsHeading: 'Dateien mit Fehlern',
};
