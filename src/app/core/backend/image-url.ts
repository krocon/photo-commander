import { convertFileSrc } from '@tauri-apps/api/core';
import { detectHost } from './host';

/** Images the backend serves for photos a scan listed: small tiles and large pictures. */
export type ImageKind = 'thumb' | 'photo';

/** The URI schemes of the desktop app (Rust `lib.rs`). */
export const IMAGE_SCHEMES: Record<ImageKind, string> = { thumb: 'pcthumb', photo: 'pcphoto' };

/**
 * The URL of an image (design 001 §4.3). `path` is made of ids only (`<scan>.<photo>.<size>`),
 * never of a file path. Desktop: the app's own scheme in the form of the OS
 * (`pcthumb://localhost/…`, on Windows `http://pcthumb.localhost/…`); browser: a route of the
 * server, relative to the page.
 */
export function imageUrl(kind: ImageKind, path: string): string {
  return detectHost() === 'web' ? `${kind}/${path}` : convertFileSrc(path, IMAGE_SCHEMES[kind]);
}
