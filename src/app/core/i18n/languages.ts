/** The languages of the app, by their own names (A34). English is the source. */
export const LANGUAGES = { en: 'English', de: 'Deutsch' } as const;

export type Language = keyof typeof LANGUAGES;
export const LANGUAGE_CODES = Object.keys(LANGUAGES) as Language[];

/** The language for a tag like `de-AT`: its first part. */
export function matchLanguage(tag: string | null | undefined): Language | undefined {
  const code = (tag ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_CODES.find((c) => c === code);
}
