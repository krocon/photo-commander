import { computed } from '@angular/core';
import { catalogProblems } from '../../../testing/catalog-check';
import {
  CATALOGS,
  language,
  languageHint,
  localeFor,
  setLanguage,
  systemLanguage,
  translatable,
} from './i18n';
import { matchLanguage } from './languages';

describe('i18n', () => {
  afterEach(() => {
    CATALOGS.delete('test.a');
    setLanguage('en');
  });

  it('follows the language signal, functions included', () => {
    const t = translatable(
      'test.a',
      { hi: 'Hello', n: (k: number) => `${k} files`, sub: { x: 'X' } },
      { de: { hi: 'Hallo', n: (k: number) => `${k} Dateien`, sub: { x: 'Ix' } } },
    );
    const c = computed(() => t.hi);
    expect(c()).toBe('Hello');
    setLanguage('de');
    expect([language(), document.documentElement.lang, c()]).toEqual(['de', 'de', 'Hallo']);
    expect(t.n(3)).toBe('3 Dateien');
    expect(t.sub.x).toBe('Ix');
  });

  it('falls back to English for a missing key, and the check finds it', () => {
    const t = translatable('test.a', { a: 'A', b: 'B' }, { de: { a: 'Ä' } as never });
    setLanguage('de');
    expect([t.a, t.b]).toEqual(['Ä', 'B']);
    CATALOGS.set('broken', CATALOGS.get('test.a')!);
    expect(catalogProblems()).toContain('broken.b: missing');
    CATALOGS.delete('broken');
  });

  it('takes the first language of the system that the app speaks', () => {
    expect(systemLanguage(['de-AT', 'en'])).toBe('de');
    expect(systemLanguage(['fr-FR', 'de'])).toBe('de');
    expect(systemLanguage(['ja-JP'])).toBe('en');
    expect(systemLanguage([])).toBe('en');
    expect(languageHint('de')).toBe('de');
    expect(matchLanguage('')).toBeUndefined();
  });

  it('locales for Intl keep the region of the system', () => {
    expect(localeFor('de', ['de-AT'])).toBe('de-AT');
    expect(localeFor('en', ['de-DE'])).toBe('en-DE');
    expect(localeFor('de', [])).toBe('de');
  });
});
