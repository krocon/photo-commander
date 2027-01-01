import { ERROR_TEXTS } from './fs-error-texts';

/** The error codes of the backend (Rust `error.rs`). New codes go into both files and the texts. */
const BACKEND_CODES = [
  'not_found',
  'permission_denied',
  'not_a_directory',
  'invalid_path',
  'no_home_directory',
  'io',
  'outside_library',
  'overlaps_app_data',
  'in_photo_folder',
  'unknown_scan',
  'unknown_photo',
  'unsupported_format',
  'unsupported_image',
  'image_too_large',
  'busy',
  'program_not_found',
  'invalid_menu',
  'invalid_settings',
  'read_only',
  'invalid_sidecar',
  'unknown_variant',
  'variant_exists',
  'would_overwrite_original',
  'detection_unavailable',
  'invalid_argument',
] as const;

export type FsErrorCode =
  | (typeof BACKEND_CODES)[number]
  /** Frontend only: no backend answers (`pnpm start` without one, or the connection is gone). */
  | 'backend_unavailable'
  /** Frontend only: we stopped listening ourselves (A5) – never shown. */
  | 'cancelled'
  /** Frontend only: something that is no `FsError` was thrown. */
  | 'unknown';

/** `FsError { code, message, path }` of Rust. The UI never shows Rust's `message`. */
export interface FsError {
  code: FsErrorCode;
  message: string;
  path?: string | null;
}

const KNOWN: readonly FsErrorCode[] = [
  ...BACKEND_CODES,
  'backend_unavailable',
  'cancelled',
  'unknown',
];

/** The caller gave the stream up. */
export function cancelled(): FsError {
  return { code: 'cancelled', message: 'given up' };
}

/** No backend answers – the desktop window is not there, the server is down or the connection lost. */
export function backendUnavailable(message = 'the backend does not answer'): FsError {
  return { code: 'backend_unavailable', message };
}

export function isFsError(value: unknown): value is FsError {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<FsError>;
  return typeof v.code === 'string' && typeof v.message === 'string';
}

/** Whatever was thrown → an `FsError` (unknown codes become `unknown`). */
export function toFsError(value: unknown): FsError {
  if (isFsError(value)) {
    return KNOWN.includes(value.code) ? value : { ...value, code: 'unknown' };
  }
  const message = value instanceof Error ? value.message : String(value);
  return { code: 'unknown', message };
}

/** User-facing text for an error, in the language of the UI (catalog `fs-error-texts.ts`). */
export function describeFsError(error: FsError): string {
  return ERROR_TEXTS[error.code] ?? ERROR_TEXTS.unknown;
}
