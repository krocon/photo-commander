import base from './keymap.base.json';
import mac from './keymap.mac.json';
import other from './keymap.other.json';
import { actionDef, ActionContext, CONTEXTS } from './action-catalog';
import { Os } from './platform';
import { normalizeChord } from './shortcut';

type KeymapFile = Record<ActionContext, Record<string, string>>;

/** = Rust `keymap_file.rs`, which drops what is beyond. */
const MAX_CHORDS = 8;
const MAX_CHORD_BYTES = 40;

/** A valid entry of `keymap.json`: a known action that can have other keys, and only chords. */
export function isBinding(id: string, chords: unknown): chords is string[] {
  const def = actionDef(id);
  if (!def || def.builtin || !Array.isArray(chords) || chords.length > MAX_CHORDS) return false;
  return chords.every(
    (c) =>
      typeof c === 'string' &&
      new TextEncoder().encode(c).length <= MAX_CHORD_BYTES &&
      !/\p{Cc}/u.test(c) &&
      // valid is the same on every system
      normalizeChord(c, 'other') !== null,
  );
}

/** The shortcuts in force: context → chord → action, and action → chords. */
export interface Keymap {
  byContext: Record<ActionContext, Map<string, string>>;
  chords: Map<string, string[]>;
  /** Notes for the console: unknown actions, bad chords in the user's file. */
  notes: string[];
}

/**
 * Base + OS keymap, then the user's overrides (`keymap.json`): an action named there gets
 * exactly those chords (`[]` = none) in its own context; a chord taken by another action of the
 * same context moves to the overriding one. From comic-commander-tauri `keymap.ts`.
 */
export function buildKeymap(os: Os, overrides: Record<string, string[]> = {}): Keymap {
  const notes: string[] = [];
  const byContext: Keymap['byContext'] = {
    global: new Map(),
    tree: new Map(),
    grid: new Map(),
    viewer: new Map(),
  };
  const files = [base as KeymapFile, (os === 'mac' ? mac : other) as KeymapFile];
  for (const file of files) {
    for (const ctx of CONTEXTS) {
      for (const [chord, id] of Object.entries(file[ctx] ?? {})) {
        const c = normalizeChord(chord, os);
        if (c && actionDef(id)) byContext[ctx].set(c, id);
        else notes.push(`keymap: ${chord} → ${id} ignored`);
      }
    }
  }
  for (const [id, chords] of Object.entries(overrides)) {
    const def = actionDef(id);
    if (!def) {
      notes.push(`keymap.json: unknown action ${id}`);
      continue;
    }
    const map = byContext[def.context];
    for (const [c, a] of [...map]) if (a === id) map.delete(c);
    for (const chord of chords) {
      const c = normalizeChord(chord, os);
      if (c && !def.builtin) map.set(c, id);
      else notes.push(`keymap.json: bad shortcut ${chord} for ${id}`);
    }
  }
  const chords = new Map<string, string[]>();
  for (const map of Object.values(byContext)) {
    for (const [c, id] of map) chords.set(id, [...(chords.get(id) ?? []), c]);
  }
  return { byContext, chords, notes };
}
