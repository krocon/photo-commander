import { computed, signal } from '@angular/core';
import { Language, matchLanguage } from './languages';

/**
 * Runtime i18n without a library (A34), from comic-commander-tauri `core/i18n/i18n.ts`, for two
 * languages. English is the source; a catalog is a typed object of strings and functions.
 * {@link translatable} returns a proxy that reads the language signal on every access –
 * templates and `computed`s follow a language switch, components keep `readonly t = XX_TEXTS`.
 */
export type { Language } from './languages';

/** Same keys and signatures as the English catalog, strings widened. */
export type Translation<T> = T extends (...args: infer A) => infer R
  ? (...args: A) => Translation<R>
  : T extends string
    ? string
    : T extends readonly (infer E)[]
      ? readonly Translation<E>[]
      : T extends object
        ? { readonly [K in keyof T]: Translation<T[K]> }
        : T;

const current = signal<Language>('en');

/** The UI language (reactive). */
export const language = current.asReadonly();

export function setLanguage(lang: Language): void {
  current.set(lang);
  if (typeof document !== 'undefined') document.documentElement.lang = lang;
}

/** `localStorage` key: the language of the last session. */
export const LANGUAGE_HINT_KEY = 'pc.language';

/** The language of the last session, or of the system: known before the settings are read. */
export function languageHint(stored: string | null): Language {
  return matchLanguage(stored) ?? systemLanguage();
}

function systemLocales(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  return navigator.languages?.length ? navigator.languages : [navigator.language];
}

/** The first preferred language of the system that the app speaks, else English. */
export function systemLanguage(locales: readonly string[] = systemLocales()): Language {
  for (const tag of locales) {
    const match = matchLanguage(tag);
    if (match) return match;
  }
  return 'en';
}

/**
 * Locale for `Intl`: the system locale if it is in the UI language (keeps the region: `de-AT`),
 * else the UI language with the system's region (`en-DE`: English words, German date order).
 */
export function localeFor(lang: Language, locales: readonly string[] = systemLocales()): string {
  const sys = locales[0] ?? '';
  if (matchLanguage(sys) === lang) return sys;
  const region = sys.split('-').find((p, i) => i > 0 && /^[A-Za-z]{2}$/.test(p));
  return region ? `${lang}-${region.toUpperCase()}` : lang;
}

/** The `Intl` locale of the current language (reactive). */
export const locale = computed(() => localeFor(current()));

/** All catalogs (completeness test). */
export const CATALOGS = new Map<string, { readonly en: object; readonly de: object }>();

/** A catalog that follows the language; a key missing in the translation falls back to English. */
export function translatable<T extends object>(
  name: string,
  en: T,
  tr: { readonly de: Translation<T> },
): Translation<T> {
  CATALOGS.set(name, { en, de: tr.de as object });
  return new Proxy(en, {
    get(target, prop, receiver) {
      const de = tr.de as Record<PropertyKey, unknown>;
      return current() === 'de' && prop in de ? de[prop] : Reflect.get(target, prop, receiver);
    },
  }) as unknown as Translation<T>;
}
