import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { FakeSettingsApi } from '../../../testing/fake-settings-api';
import { HOST } from '../backend/host';
import { DEVICE_STORE } from '../settings/device-store';
import { SettingsApi } from '../settings/settings-api';
import { SettingsStore } from '../settings/settings.store';
import { contrast, over, parseColor, Rgba } from './color';
import {
  applyThemeHint,
  THEME_HINT_KEY,
  THEMES,
  ThemeService,
  windowThemeOf,
} from './theme.service';
// @ts-expect-error – node module in a spec (vitest runs in node)
import { readFileSync } from 'node:fs';

/** The token blocks of `styles.css` by scheme (`light` = `:root`). */
function schemes(): Record<string, Record<string, string>> {
  const css: string = readFileSync('src/styles.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const out: Record<string, Record<string, string>> = {};
  const blocks = css.matchAll(/(^|\n)(:root(?:\[data-theme='(\w+)'\])?) \{([^}]*)\}/g);
  for (const m of blocks) {
    const tokens: Record<string, string> = {};
    for (const d of m[4].matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens[d[1]] = d[2].trim();
    out[m[3] ?? 'light'] = tokens;
  }
  return out;
}

/** Text on ground: at least 4.5 (WCAG AA); lines that only mark a state: at least 3. */
const PAIRS: readonly (readonly [text: string, ground: string, min: number])[] = [
  ['--color-text', '--color-bg', 4.5],
  ['--color-text', '--color-surface', 4.5],
  ['--color-text', '--color-surface-2', 4.5],
  ['--color-text', '--color-hover', 4.5],
  ['--color-text-muted', '--color-bg', 4.5],
  ['--color-text-muted', '--color-surface', 4.5],
  ['--color-text-muted', '--color-surface-2', 4.5],
  ['--color-text-muted', '--color-hover', 4.5],
  ['--color-accent-text', '--color-accent', 4.5],
  ['--color-error', '--color-surface', 4.5],
  ['--color-error', '--color-bg', 4.5],
  ['--color-warning', '--color-surface', 4.5],
  ['--color-warning', '--color-surface-2', 4.5],
  ['--color-grid-text', '--color-grid-bg', 4.5],
  ['--color-grid-text-muted', '--color-grid-bg', 4.5],
  ['--color-grid-text-muted', '--color-tile', 4.5],
  ['--color-badge-text', '--color-badge-bg', 4.5],
  ['--color-viewer-text', '--color-viewer-bg', 4.5],
  ['--color-viewer-text', '--color-viewer-bar', 4.5],
  ['--color-accent', '--color-surface', 3],
  ['--color-accent', '--color-hover', 3],
  ['--color-focus', '--color-bg', 3],
  ['--color-focus', '--color-surface', 3],
  ['--color-focus', '--color-surface-2', 3],
  ['--color-focus', '--color-grid-bg', 3],
  ['--color-focus', '--color-viewer-bg', 3],
  ['--color-border', '--color-surface', 1.2],
  ['--pc-star', '--color-surface', 3],
  ['--pc-star', '--color-hover', 3],
  ['--pc-color-red', '--color-surface', 3],
  ['--pc-color-red', '--color-hover', 3],
  ['--pc-color-yellow', '--color-surface', 3],
  ['--pc-color-yellow', '--color-hover', 3],
  ['--pc-color-green', '--color-surface', 3],
  ['--pc-color-green', '--color-hover', 3],
  ['--pc-color-blue', '--color-surface', 3],
  ['--pc-color-blue', '--color-hover', 3],
  ['--color-badge-text', '--pc-rejected-bg', 4.5],
  ['--pc-overlay-star', '--color-badge-bg', 4.5],
  ['--pc-overlay-star', '--color-viewer-bar', 4.5],
  ['--pc-overlay-red', '--color-badge-bg', 3],
  ['--pc-overlay-yellow', '--color-badge-bg', 3],
  ['--pc-overlay-green', '--color-badge-bg', 3],
  ['--pc-overlay-blue', '--color-badge-bg', 3],
  ['--color-viewer-bg', '--pc-overlay-blue', 4.5],
  ['--pc-selected-ring', '--color-grid-bg', 3],
  ['--pc-selected-ring', '--color-tile', 3],
  ['--color-accent-text', '--pc-selected-ring', 4.5],
  ['--color-grid-text', '--pc-selected-bg', 4.5],
  ['--pc-variant-text', '--pc-variant-bg', 4.5],
  ['--pc-mask-add', '--color-viewer-bg', 3],
  ['--pc-mask-subtract', '--color-viewer-bg', 3],
  ['--pc-mask-outline', '--color-viewer-bg', 3],
  ['--pc-spot-target', '--color-viewer-bg', 3],
  ['--pc-spot-source', '--color-viewer-bg', 3],
  ['--pc-eye-sharp', '--color-badge-bg', 4.5],
  ['--pc-eye-warn', '--color-badge-bg', 4.5],
  ['--pc-eye-closed', '--color-badge-bg', 4.5],
  ['--pc-eye-sharp', '--color-viewer-bar', 4.5],
  ['--pc-eye-warn', '--color-viewer-bar', 4.5],
  ['--pc-eye-closed', '--color-viewer-bar', 4.5],
];

describe('colour schemes (A34)', () => {
  const all = schemes();

  it('styles.css has a block for every scheme of the setting', () => {
    // `system` is light, and the dark block again inside the media query
    expect(Object.keys(all).sort()).toEqual(['dark', 'light']);
    expect([...THEMES].sort()).toEqual(['dark', 'light', 'system']);
    const css: string = readFileSync('src/styles.css', 'utf8');
    expect(css).toContain(":root[data-theme='system'],\n  :root:not([data-theme]) {");
  });

  it('every scheme sets every colour token of the light one', () => {
    const colours = Object.keys(all['light']).filter(
      (t) => t.startsWith('--color-') || t.startsWith('--pc-') || t === '--shadow-popup',
    );
    for (const [name, tokens] of Object.entries(all)) {
      const missing = colours.filter((t) => !(t in tokens));
      expect(missing, name).toEqual([]);
    }
  });

  it('the dark block in the media query is the dark scheme', () => {
    const css: string = readFileSync('src/styles.css', 'utf8');
    const media = /:root:not\(\[data-theme\]\) \{([^}]*)\}/.exec(css)![1];
    const dark = /:root\[data-theme='dark'\] \{([^}]*)\}/.exec(css)![1];
    expect(media.replace(/\s+/g, ' ')).toBe(dark.replace(/\s+/g, ' '));
  });

  it('texts and marks have enough contrast in every scheme (WCAG AA)', () => {
    const problems: string[] = [];
    for (const [name, tokens] of Object.entries(all)) {
      const colour = (token: string): Rgba => {
        const c = parseColor(tokens[token] ?? '');
        if (!c) throw new Error(`${name}: ${token} = ${tokens[token]} is not a colour we can read`);
        return c;
      };
      for (const [text, ground, min] of PAIRS) {
        // a translucent ground lies on the grid or on the page ground
        let g = colour(ground);
        if (g.a < 1) g = over(g, colour('--color-grid-bg'));
        let t = colour(text);
        if (t.a < 1) t = over(t, g);
        const ratio = contrast(t, g);
        if (ratio < min) {
          problems.push(`${name}: ${text} on ${ground} = ${ratio.toFixed(2)} (< ${min})`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('reads the colour notations of styles.css', () => {
    expect(parseColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor('#0098DB')).toEqual({ r: 0, g: 152, b: 219, a: 1 });
    expect(parseColor('rgb(15 18 25 / 45%)')).toEqual({ r: 15, g: 18, b: 25, a: 0.45 });
    expect(parseColor('rgb(1 2 3)')).toEqual({ r: 1, g: 2, b: 3, a: 1 });
    expect(parseColor('color-mix(in srgb, red, blue)')).toBeNull();
    expect(contrast(parseColor('#000')!, parseColor('#fff')!)).toBeCloseTo(21, 5);
    expect(over({ r: 0, g: 0, b: 0, a: 0.5 }, parseColor('#fff')!).r).toBeCloseTo(127.5, 5);
  });
});

describe('ThemeService', () => {
  function make(stored: Record<string, unknown> = {}) {
    const api = new FakeSettingsApi();
    api.stored = stored;
    const device = new Map<string, string>();
    const store = {
      getItem: (k: string) => device.get(k) ?? null,
      setItem: (k: string, v: string) => void device.set(k, v),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: SettingsApi, useValue: api },
        { provide: HOST, useValue: 'desktop' },
        { provide: DEVICE_STORE, useValue: store },
      ],
    });
    return {
      api,
      device,
      store,
      settings: TestBed.inject(SettingsStore),
      theme: TestBed.inject(ThemeService),
    };
  }
  const attr = () => document.documentElement.dataset['theme'];

  it('sets the scheme on <html>, remembers it and tells the window', async () => {
    document.documentElement.dataset['theme'] = 'dark';
    const t = make({ 'appearance.theme': 'light' });
    t.theme.start();
    TestBed.tick();
    // not before the settings are read: the hint of the last session stands
    expect(attr()).toBe('dark');
    await t.settings.init();
    TestBed.tick();
    expect(attr()).toBe('light');
    expect(t.device.get(THEME_HINT_KEY)).toBe('light');
    expect(t.api.calls).toContain('window light');
    t.settings.set('appearance.theme', 'dark');
    TestBed.tick();
    expect(attr()).toBe('dark');
    expect(t.api.calls.at(-1)).toBe('window dark');
    t.settings.set('appearance.theme', 'system');
    TestBed.tick();
    expect(attr()).toBe('system');
    expect(t.api.calls.at(-1)).toBe('window system');
  });

  it('applies the hint of the last session before Angular starts', () => {
    const t = make();
    document.documentElement.dataset['theme'] = 'dark';
    t.device.set(THEME_HINT_KEY, 'light');
    applyThemeHint(document, t.store);
    expect(attr()).toBe('light');
    t.device.set(THEME_HINT_KEY, 'javascript:alert(1)');
    applyThemeHint(document, t.store);
    expect(attr()).toBe('light');
    applyThemeHint(document, null);
    expect(attr()).toBe('light');
    document.documentElement.dataset['theme'] = 'dark';
  });

  it('switches transitions off for reduced motion instead of shortening them', () => {
    // a rule for every element also reaches widths and heights: with any duration at all the
    // table reads its old size right after it has set a new one, and cuts the grid off there
    const css: string = readFileSync('src/styles.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?\})\s*\}/.exec(css)?.[1];
    expect(reduced).toContain('transition: none !important');
    expect(reduced).not.toContain('transition-duration');
  });

  it('knows which window chrome fits a scheme', () => {
    expect(THEMES.map(windowThemeOf)).toEqual(['dark', 'light', 'system']);
  });
});
