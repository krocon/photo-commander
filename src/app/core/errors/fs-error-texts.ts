import { translatable } from '../i18n/i18n';
import { ERROR_TEXTS_DE } from './fs-error-texts.de';

/** What an error means for the person in front of the app, by code. */
const EN = {
  not_found: 'Not found. It may have been moved or deleted, or the drive is gone.',
  permission_denied: 'No permission to read this.',
  not_a_directory: 'This is not a folder.',
  invalid_path: 'This path is not valid.',
  no_home_directory: 'The home folder was not found.',
  io: 'Reading failed.',
  outside_library: 'This folder lies outside the start folder.',
  overlaps_app_data:
    'This folder contains the settings and the cache of Photo Commander and cannot be the start folder. Choose a folder with photos, for example “Pictures”.',
  in_photo_folder:
    'This folder belongs to your photos, and Photo Commander never writes there. Choose another one.',
  unknown_scan: 'The folder has to be opened again.',
  unknown_photo: 'This photo is not in the opened folder.',
  unsupported_format: 'This format cannot be shown.',
  unsupported_image: 'The file is damaged.',
  image_too_large: 'The image is too large to be shown.',
  busy: 'Too much to do at once. Try again in a moment.',
  program_not_found: 'The program for this was not found.',
  invalid_menu: 'The menu could not be built.',
  invalid_settings: 'These settings are not valid.',
  read_only: 'Read-only mode: changes cannot be saved.',
  invalid_sidecar: 'The sidecar file is damaged or not valid.',
  unknown_variant: 'This development variant does not exist.',
  variant_exists: 'A development variant with this number already exists.',
  would_overwrite_original:
    'Export stopped to protect your original photo. Choose a different folder or filename option.',
  detection_unavailable:
    'Automatic face detection is not available in this build. Click directly on the teeth instead.',
  invalid_argument: 'The request parameters are not valid.',
  backend_unavailable: 'No connection to Photo Commander.',
  cancelled: 'Cancelled.',
  unknown: 'Something went wrong.',
} as const;

export type ErrorTextsEn = typeof EN;
export const ERROR_TEXTS = translatable('errors', EN, { de: ERROR_TEXTS_DE });
