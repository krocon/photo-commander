import { computed } from '@angular/core';
import { locale } from './i18n';

/**
 * Numbers, dates and sizes in the language of the UI, reactive like the catalogs. From
 * comic-commander-tauri `core/i18n/format.ts`.
 */
const numbers = computed(() => new Intl.NumberFormat(locale()));
const oneDigit = computed(() => new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }));
const dateTimes = computed(
  () => new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }),
);
/** The clock of the camera has no time zone; Rust sends it as if it were UTC (design 001 §4.1). */
const cameraTimes = computed(
  () =>
    new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }),
);

/** `12,345` / `12.345`. */
export function num(n: number): string {
  return numbers().format(n);
}

/** At most one decimal: `2.8` / `2,8`. */
export function num1(n: number): string {
  return oneDigit().format(n);
}

export function dateTime(ms: number): string {
  return dateTimes().format(ms);
}

/** The time a photo was taken, as the clock of the camera showed it. */
export function cameraTime(ms: number): string {
  return cameraTimes().format(ms);
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** A file size in binary steps with at most one decimal: `1.4 GB` / `1,4 GB`. */
export function bytes(n: number): string {
  let value = Math.max(0, n);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? num(value) : num1(value)} ${UNITS[unit]}`;
}
