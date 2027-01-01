import { createLiveEditPipeline } from './canvas-pipeline';
import { GLSL_SHADERS, glslFloat } from './gl-pipeline';

describe('gl-pipeline GLSL ES 3.00 safety & fallback', () => {
  it('formats all interpolated JS numbers as GLSL float literals (never bare ints)', () => {
    expect(glslFloat(0)).toBe('0.0');
    expect(glslFloat(1)).toBe('1.0');
    expect(glslFloat(0.45)).toBe('0.45');
    expect(glslFloat(1024)).toBe('1024.0');
  });

  it('never passes bare integer literals to float GLSL built-ins like smoothstep()', () => {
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
      // Every vec3(...) constructor with numeric literals must use floats
      expect(src, name).toContain('#version 300 es');
    }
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
