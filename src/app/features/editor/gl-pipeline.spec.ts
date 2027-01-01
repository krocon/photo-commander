import { createLiveEditPipeline } from './canvas-pipeline';
import { parseMaskSpec } from './edit-math';
import { GLSL_SHADERS, glslFloat, maskGeometryCacheKey } from './gl-pipeline';

describe('gl-pipeline GLSL ES 3.00 safety & fallback', () => {
  it('formats all interpolated JS numbers as GLSL float literals (never bare ints)', () => {
    expect(glslFloat(0)).toBe('0.0');
    expect(glslFloat(1)).toBe('1.0');
    expect(glslFloat(0.45)).toBe('0.45');
    expect(glslFloat(1024)).toBe('1024.0');
  });

  it('never passes bare integer literals to float GLSL built-ins like smoothstep()', () => {
    expect(Object.keys(GLSL_SHADERS)).toEqual(
      expect.arrayContaining([
        'vert',
        'point',
        'geom',
        'sharpen',
        'maskShape',
        'maskComposite',
        'spotHeal',
        'lineHeal',
        'bilateral',
        'contour',
      ]),
    );
    for (const [name, src] of Object.entries(GLSL_SHADERS)) {
      // Every smoothstep(a, b, x) argument that is a numeric literal must contain a decimal point.
      for (const m of src.matchAll(/smoothstep\(([^)]+)\)/g)) {
        const args = m[1].split(',').map((a) => a.trim());
        for (const arg of args) {
          if (/^-?\d+$/.test(arg)) {
            throw new Error(`${name} shader has bare integer literal "${arg}" in ${m[0]}`);
          }
        }
      }
      expect(src, name).toContain('#version 300 es');
    }
  });

  it('keeps mask geometry cache key stable across slider changes and updates when shapes change (A67)', () => {
    const baseSpec = parseMaskSpec({
      opacity: 100,
      mask: {
        shapes: [
          {
            id: 'sh_1',
            kind: 'polygon',
            points: [
              [0.2, 0.2],
              [0.8, 0.2],
              [0.5, 0.8],
            ],
            feather: 0.004,
          },
        ],
      },
      ops: [{ id: 's1', op: 'neutralize', enabled: true, params: { yellowReduce: 35 } }],
    })!;
    const sliderDraggedSpec = parseMaskSpec({
      opacity: 60,
      invert: true,
      mask: {
        shapes: [
          {
            id: 'sh_1',
            kind: 'polygon',
            points: [
              [0.2, 0.2],
              [0.8, 0.2],
              [0.5, 0.8],
            ],
            feather: 0.004,
          },
        ],
        range: { l: { min: 0.24, max: 0.94, feather: 0.08 } },
      },
      ops: [{ id: 's1', op: 'neutralize', enabled: true, params: { yellowReduce: 80, lift: 25 } }],
    })!;
    const movedShapeSpec = parseMaskSpec({
      opacity: 100,
      mask: {
        shapes: [
          {
            id: 'sh_1',
            kind: 'polygon',
            points: [
              [0.25, 0.2],
              [0.8, 0.2],
              [0.5, 0.8],
            ],
            feather: 0.004,
          },
        ],
      },
      ops: [],
    })!;

    expect(maskGeometryCacheKey(1600, 1200, baseSpec.shapes)).toBe(
      maskGeometryCacheKey(1600, 1200, sliderDraggedSpec.shapes),
    );
    expect(maskGeometryCacheKey(1600, 1200, baseSpec.shapes)).not.toBe(
      maskGeometryCacheKey(1600, 1200, movedShapeSpec.shapes),
    );
    expect(maskGeometryCacheKey(1600, 1200, baseSpec.shapes)).not.toBe(
      maskGeometryCacheKey(800, 600, baseSpec.shapes),
    );
  });

  it('falls back to Canvas2D without locking the display canvas if WebGL2 fails during init', () => {
    const display = document.createElement('canvas');
    const requestedContexts: string[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'canvas') {
        vi.spyOn(el as HTMLCanvasElement, 'getContext').mockImplementation(((kind: string) => {
          if (kind === 'webgl2') {
            // Simulate WebGL2 context that fails shader compile on the probe canvas
            return {
              VERTEX_SHADER: 1,
              FRAGMENT_SHADER: 2,
              COMPILE_STATUS: 3,
              getExtension: () => null,
              createShader: () => ({}),
              shaderSource: () => undefined,
              compileShader: () => undefined,
              getShaderParameter: () => false,
              getShaderInfoLog: () => 'simulated compile failure',
              deleteShader: () => undefined,
            } as unknown as WebGL2RenderingContext;
          }
          return null;
        }) as HTMLCanvasElement['getContext']);
      }
      return el;
    }) as typeof document.createElement);

    vi.spyOn(display, 'getContext').mockImplementation(((kind: string) => {
      requestedContexts.push(kind);
      return null;
    }) as HTMLCanvasElement['getContext']);

    const pipeline = createLiveEditPipeline(display, document);
    expect(pipeline.backend).toBe('canvas2d');
    // Crucial: display canvas was NEVER touched with getContext('webgl2')!
    expect(requestedContexts).not.toContain('webgl2');
    vi.restoreAllMocks();
  });
});
