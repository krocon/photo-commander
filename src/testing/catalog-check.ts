import { CATALOGS } from '../app/core/i18n/i18n';

/** Checks the German texts against the English ones (only for tests); `[]` = all there. */
type Fn = (...args: unknown[]) => unknown;

function check(path: string, en: unknown, de: unknown, problems: string[]): void {
  if (typeof en !== typeof de) {
    problems.push(`${path}: ${de === undefined ? 'missing' : 'another type'}`);
  } else if (typeof en === 'string') {
    if (!en.trim() !== !(de as string).trim()) problems.push(`${path}: empty`);
  } else if (typeof en === 'function') {
    for (const args of [
      [5, 7, 9],
      ['Qxa', 'Qxb', 'Qxc'],
      [5, 'Qxb', 9],
    ]) {
      let a: unknown;
      try {
        a = (en as Fn)(...args);
      } catch {
        continue; // not the arguments this text takes
      }
      if (typeof a !== 'string' || /NaN|undefined|\[object/.test(a)) continue;
      const b = String((de as Fn)(...args));
      for (const arg of args) {
        if (a.includes(String(arg)) && !b.includes(String(arg)))
          problems.push(`${path}: lost ${arg} – ${b}`);
      }
    }
  } else if (en && typeof en === 'object') {
    const of = (x: unknown, k: string) => (x as Record<string, unknown>)[k];
    for (const k of Object.keys(en)) check(`${path}.${k}`, of(en, k), of(de, k), problems);
    for (const k of Object.keys(de as object).filter((k) => !(k in en)))
      problems.push(`${path}.${k}: not in English`);
  }
}

export function catalogProblems(): string[] {
  const problems: string[] = [];
  for (const [name, { en, de }] of CATALOGS)
    if (!name.startsWith('test.')) check(name, en, de, problems);
  return problems;
}
