import { ActionContext, ACTIONS, CONTEXTS } from './action-catalog';
import { ACTION_LABELS_DE } from './action-catalog.de';
import { buildKeymap, isBinding } from './keymap';
import { normalizeChord } from './shortcut';

const SYSTEMS = ['mac', 'other'] as const;

/** Reachable without a key of their own: buttons, the palette and the menu lead there. */
const WITHOUT_KEY = [
  /^view\.(fit|names|badges|folders)$/,
  /^photos\.(sort|format)\./,
  /^photos\.analyzeEyes$/,
  /^photo\.(duplicateVariant|renameVariant|deleteVariant)$/,
  /^editor\.(reset|savePreset|applyPreset|setSeriesReference|matchSeriesLook)$/,
  /^app\.(about|exportSettings|importSettings)$/,
  /^app\.focusMenu$/,
];

describe('keymap', () => {
  it('has only known actions, each in its own context, and valid chords', () => {
    for (const os of SYSTEMS) {
      const k = buildKeymap(os);
      expect(k.notes).toEqual([]);
      const contextOf = new Map(ACTIONS.map((a) => [a.id, a.context]));
      for (const ctx of CONTEXTS) {
        for (const [chord, id] of k.byContext[ctx]) expect(contextOf.get(id), chord).toBe(ctx);
      }
    }
  });

  it('gives every action a key, except the ones listed here', () => {
    const k = buildKeymap('other');
    const missing = ACTIONS.filter((a) => !a.builtin && !k.chords.has(a.id)).map((a) => a.id);
    expect(missing.filter((id) => !WITHOUT_KEY.some((r) => r.test(id)))).toEqual([]);
  });

  it('never binds a key the table handles itself while the grid has the focus (A29)', () => {
    const builtin = ACTIONS.flatMap((a) => a.builtin ?? []);
    expect(builtin).toContain('Space');
    for (const os of SYSTEMS) {
      const k = buildKeymap(os);
      for (const ctx of ['grid', 'global'] satisfies ActionContext[]) {
        for (const key of builtin) {
          expect(k.byContext[ctx].has(normalizeChord(key, os)!), `${ctx} ${key}`).toBe(false);
        }
      }
    }
  });

  it('a global shortcut works in the large view, unless the large view uses the key', () => {
    const k = buildKeymap('other');
    const taken = [...k.byContext.viewer.keys()].filter((c) => k.byContext.global.has(c));
    // D opens the large view and moves the photo in it (E6); g closes it either way; J is the
    // layout of the grid (A44) and the next photo
    expect(taken.sort()).toEqual(['Mod++', 'Mod+-', 'Mod+0', 'Mod+=', 'd', 'g', 'j']);
  });

  it('has the keys of a context menu wherever there is one', () => {
    for (const os of SYSTEMS) {
      const { byContext } = buildKeymap(os);
      for (const ctx of ['tree', 'grid', 'viewer'] satisfies ActionContext[]) {
        expect(byContext[ctx].get('Shift+F10'), ctx).toBe(`${ctx}.menu`);
        expect(byContext[ctx].get('ContextMenu'), ctx).toBe(`${ctx}.menu`);
      }
    }
  });

  it('differs per OS where it must', () => {
    expect(buildKeymap('mac').byContext.global.get('Mod+Ctrl+f')).toBe('view.fullscreen');
    expect(buildKeymap('other').byContext.global.get('F10')).toBe('app.focusMenu');
    expect(buildKeymap('mac').byContext.global.has('F10')).toBe(false);
  });

  it('applies the user overrides', () => {
    const k = buildKeymap('other', {
      'viewer.next': ['n', 'Ctrl+Shift+N'],
      'app.palette': [],
      'viewer.prev': ['z'],
      nope: ['x'],
      'viewer.close': ['Hyper+x'],
      'grid.move': ['x'],
    });
    expect(k.byContext.viewer.get('n')).toBe('viewer.next');
    expect(k.byContext.viewer.get('Mod+Shift+n')).toBe('viewer.next');
    expect(k.byContext.viewer.get('k')).toBeUndefined();
    // taken over by another action of the same context
    expect(k.byContext.viewer.get('z')).toBe('viewer.prev');
    expect(k.chords.get('app.palette')).toBeUndefined();
    // the keys of the table cannot be changed
    expect(k.notes).toHaveLength(3);
  });

  it('knows what a shortcut of the user is', () => {
    expect(isBinding('viewer.next', ['j', 'Cmd+Shift+P', 'Mod++'])).toBe(true);
    expect(isBinding('viewer.next', [])).toBe(true);
    for (const chords of [undefined, 'j', [''], [1], ['Hyper+x'], ['Mod+'], ['a\u0000'], [['j']]]) {
      expect(isBinding('viewer.next', chords), String(chords)).toBe(false);
    }
    // unknown, or built into the table
    expect(isBinding('nope', ['j'])).toBe(false);
    expect(isBinding('__proto__', [])).toBe(false);
    expect(isBinding('grid.move', ['j'])).toBe(false);
    // Rust counts bytes
    expect(isBinding('viewer.next', ['ü'.repeat(20)])).toBe(true);
    expect(isBinding('viewer.next', ['ü'.repeat(21)])).toBe(false);
  });

  it('every id is unique and has a German label', () => {
    const ids = ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.keys(ACTION_LABELS_DE).sort()).toEqual([...ids].sort());
  });

  it('binds Lightroom tagging shortcuts without conflicting with viewer zoom keys (E21, E22)', () => {
    for (const os of SYSTEMS) {
      const k = buildKeymap(os);
      expect(k.byContext.global.get('0')).toBe('tag.rating.0');
      expect(k.byContext.global.get('5')).toBe('tag.rating.5');
      expect(k.byContext.global.get('6')).toBe('tag.color.red');
      expect(k.byContext.global.get('9')).toBe('tag.color.blue');
      expect(k.byContext.global.get('x')).toBe('tag.rejected');
      expect(k.byContext.global.get('Shift+0')).toBe('tag.rating.0.advance');
      expect(k.byContext.global.get('Shift+5')).toBe('tag.rating.5.advance');
      expect(k.byContext.global.get('Shift+9')).toBe('tag.color.blue.advance');
      expect(k.byContext.global.get('Shift+x')).toBe('tag.rejected.advance');
      // 0 and 1 are freed from viewer so tagging works there too; z and Mod+0 remain
      expect(k.byContext.viewer.has('0')).toBe(false);
      expect(k.byContext.viewer.has('1')).toBe(false);
      expect(k.byContext.viewer.get('z')).toBe('viewer.toggleActual');
      expect(k.byContext.viewer.get('Mod+0')).toBe('viewer.fit');
    }
  });

  it('binds variant stacking, variant creation and grid multi-select shortcuts (E25, E26)', () => {
    for (const os of SYSTEMS) {
      const k = buildKeymap(os);
      expect(k.byContext.global.get('v')).toBe('grid.stackVariants');
      expect(k.byContext.global.get('Mod+Shift+n')).toBe('photo.createVariant');
      expect(k.byContext.grid.get('Mod+a')).toBe('photos.selectAll');
      expect(k.byContext.grid.get('Mod+d')).toBe('photos.clearSelection');
      expect(k.byContext.grid.get('Mod+Space')).toBe('photos.toggleSelect');
    }
  });

  it('binds editor shortcuts in viewer context without conflicting with global keys (E28–E31)', () => {
    for (const os of SYSTEMS) {
      const k = buildKeymap(os);
      expect(k.byContext.viewer.get('e')).toBe('editor.toggle');
      expect(k.byContext.viewer.get('c')).toBe('editor.crop');
      expect(k.byContext.viewer.get('q')).toBe('editor.spotHeal');
      expect(k.byContext.viewer.get('Shift+q')).toBe('editor.spotPins');
      expect(k.byContext.viewer.get('u')).toBe('editor.lineHeal');
      expect(k.byContext.viewer.get('m')).toBe('editor.masks');
      expect(k.byContext.viewer.get('o')).toBe('editor.maskOverlay');
      expect(k.byContext.viewer.get('Shift+o')).toBe('editor.maskOverlayStyle');
      expect(k.byContext.viewer.get(',')).toBe('editor.brushSmaller');
      expect(k.byContext.viewer.get('.')).toBe('editor.brushLarger');
      expect(k.byContext.viewer.get('\\')).toBe('editor.compare');
      expect(k.byContext.viewer.get('Shift+v')).toBe('editor.compare');
      expect(k.byContext.viewer.get('|')).toBe('editor.compareSplit');
      expect(k.byContext.viewer.get('y')).toBe('editor.compareSplit');
      expect(k.byContext.viewer.get('Mod+z')).toBe('editor.undo');
      expect(k.byContext.viewer.get('Mod+Shift+z')).toBe('editor.redo');
      expect(k.byContext.viewer.get('Mod+y')).toBe('editor.redo');
    }
  });

  it('binds batch develop and photo export shortcuts (E32, E33)', () => {
    for (const os of SYSTEMS) {
      const k = buildKeymap(os);
      expect(k.byContext.global.get('Mod+Alt+c')).toBe('editor.copyOps');
      expect(k.byContext.global.get('Mod+Alt+v')).toBe('editor.pasteOps');
      expect(k.byContext.global.get('Mod+e')).toBe('photo.export');
    }
  });

  it('binds M1 culling, eye zoom, face follow and compare shortcuts without conflicts (E48, E49, E56)', () => {
    for (const os of SYSTEMS) {
      const k = buildKeymap(os);
      expect(k.byContext.global.get('n')).toBe('photos.compareSelected');
      expect(k.byContext.grid.get('c')).toBe('grid.compareSelected');
      expect(k.byContext.viewer.get('c')).toBe('editor.crop');
      expect(k.byContext.viewer.get('Shift+z')).toBe('viewer.zoomNextEye');
      expect(k.byContext.viewer.get('Shift+f')).toBe('viewer.toggleFaceFollow');
      expect(k.byContext.viewer.get('Shift+a')).toBe('editor.autoHeadshot');
      expect(k.byContext.viewer.get('Shift+k')).toBe('editor.colorGrading');
    }
  });
});
