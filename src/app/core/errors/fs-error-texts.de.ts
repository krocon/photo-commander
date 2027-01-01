import type { Translation } from '../i18n/i18n';
import type { ErrorTextsEn } from './fs-error-texts';

export const ERROR_TEXTS_DE: Translation<ErrorTextsEn> = {
  not_found: 'Nicht gefunden. Vielleicht verschoben oder gelöscht, oder das Laufwerk ist weg.',
  permission_denied: 'Keine Berechtigung zum Lesen.',
  not_a_directory: 'Das ist kein Ordner.',
  invalid_path: 'Dieser Pfad ist nicht gültig.',
  no_home_directory: 'Der Benutzerordner wurde nicht gefunden.',
  io: 'Lesen fehlgeschlagen.',
  outside_library: 'Dieser Ordner liegt außerhalb des Startordners.',
  overlaps_app_data:
    'In diesem Ordner liegen die Einstellungen und der Cache von Photo Commander, er kann nicht Startordner sein. Wähle einen Ordner mit Fotos, zum Beispiel „Bilder“.',
  in_photo_folder:
    'Dieser Ordner gehört zu deinen Fotos, und dorthin schreibt Photo Commander nie. Wähle einen anderen.',
  unknown_scan: 'Der Ordner muss neu geöffnet werden.',
  unknown_photo: 'Dieses Foto gehört nicht zum geöffneten Ordner.',
  unsupported_format: 'Dieses Format lässt sich nicht anzeigen.',
  unsupported_image: 'Die Datei ist beschädigt.',
  image_too_large: 'Das Bild ist zu groß für die Anzeige.',
  busy: 'Gerade zu viel zu tun. Versuch es gleich noch einmal.',
  program_not_found: 'Das Programm dafür wurde nicht gefunden.',
  invalid_menu: 'Das Menü konnte nicht aufgebaut werden.',
  invalid_settings: 'Diese Einstellungen sind nicht gültig.',
  read_only: 'Schreibgeschützter Modus: Änderungen können nicht gespeichert werden.',
  invalid_sidecar: 'Die Seitendatei ist beschädigt oder nicht gültig.',
  unknown_variant: 'Diese Entwicklungsvariante gibt es nicht.',
  variant_exists: 'Eine Entwicklungsvariante mit dieser Nummer existiert bereits.',
  would_overwrite_original:
    'Export gestoppt, um dein Originalfoto zu schützen. Wähle einen anderen Ordner oder eine andere Namensregel.',
  detection_unavailable:
    'Automatische Gesichtserkennung ist in diesem Build nicht verfügbar. Klicke stattdessen direkt auf die Zähne.',
  invalid_argument: 'Die Anfrageparameter sind nicht gültig.',
  backend_unavailable: 'Keine Verbindung zu Photo Commander.',
  cancelled: 'Abgebrochen.',
  unknown: 'Etwas ist schiefgegangen.',
};
