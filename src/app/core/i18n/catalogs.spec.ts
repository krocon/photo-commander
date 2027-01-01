import { catalogProblems } from '../../../testing/catalog-check';
import { ActionDef, actionDef } from '../actions/action-catalog';
import { describeFsError } from '../errors/fs-error';
import '../sidecar/sidecar-texts';
import '../../features/editor/editor-texts';
import '../../features/export/export-texts';
import { GRID_TEXTS } from '../../features/grid/grid-texts';
import '../../features/help/help-texts';
import '../../features/inspector/inspector-texts';
import '../../features/library/library-texts';
import '../../features/menus/menus-texts';
import '../../features/proofing/proofing-texts';
import '../../features/settings/settings-texts';
import '../../features/shell/shell-texts';
import '../../features/viewer/viewer-texts';
import { bytes, cameraTime, dateTime, num } from './format';
import { CATALOGS, setLanguage } from './i18n';
// @ts-expect-error – node module in a spec (vitest runs in node)
import { readdirSync, readFileSync, statSync } from 'node:fs';

function files(dir: string): string[] {
  return (readdirSync(dir) as string[]).flatMap((name) => {
    const path = `${dir}/${name}`;
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}
const ALL = files('src/app').filter((f) => !f.endsWith('.spec.ts'));

describe('texts', () => {
  afterEach(() => setLanguage('en'));

  it('this spec knows every catalog of the app', () => {
    const names = ALL.filter((f) => f.endsWith('.ts')).flatMap((f) =>
      [...(readFileSync(f, 'utf8') as string).matchAll(/translatable\(\s*'([\w.]+)'/g)].map(
        (m) => m[1],
      ),
    );
    expect(names.length).toBeGreaterThan(3);
    expect(names.filter((n) => !CATALOGS.has(n))).toEqual([]);
  });

  it('German has every text, with the same names and numbers in it', () => {
    setLanguage('en');
    expect(catalogProblems()).toEqual([]);
  });

  it('the UI follows the language without a reload', () => {
    const settings: ActionDef = actionDef('app.settings')!;
    expect(settings.label).toBe('Settings…');
    expect(GRID_TEXTS.photos(1234)).toBe('1,234 photos');
    expect(bytes(1536)).toBe('1.5 KB');
    setLanguage('de');
    expect(settings.label).toBe('Einstellungen …');
    expect(GRID_TEXTS.photos(1234)).toBe('1.234 Fotos');
    expect(num(1234.5)).toBe('1.234,5');
    expect(bytes(3 * 1024 ** 3)).toBe('3 GB');
    expect(describeFsError({ code: 'nonsense' as never, message: '' })).toBe(
      'Etwas ist schiefgegangen.',
    );
    expect(dateTime(new Date(2021, 2, 3, 14, 5).getTime())).toMatch(/03\.03\.2021, 14:05/);
    // the clock of the camera, wherever we are
    expect(cameraTime(Date.UTC(2021, 2, 3, 14, 5))).toMatch(/03\.03\.2021, 14:05/);
  });

  it('no component or template carries its own text', () => {
    const offenders: string[] = [];
    for (const f of ALL.filter(
      (f) => /\.(ts|html)$/.test(f) && !/-texts(\.de)?\.ts$|\.de\.ts$/.test(f),
    )) {
      const text: string = readFileSync(f, 'utf8');
      // text nodes of two words or more, and attributes a person reads or hears
      for (const m of text.matchAll(/>\s*([A-Z][a-z]+(?: [A-Za-z]+)+[.…!?]?)\s*</g))
        offenders.push(`${f}: ${m[1]}`);
      for (const m of text.matchAll(
        /\s(?:aria-label|title|placeholder|alt)="([A-Z][a-z]+[^"{]*)"/g,
      ))
        offenders.push(`${f}: ${m[0].trim()}`);
    }
    expect(offenders).toEqual([]);
  });
});
