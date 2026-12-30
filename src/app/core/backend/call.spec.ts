import { vi } from 'vitest';
import { call, callStream } from './call';
import { detectHost } from './host';
import { imageUrl } from './image-url';

const encoder = new TextEncoder();

function stubFetch(answer: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(answer());
  });
  return calls;
}

interface Tauri {
  isTauri?: boolean;
  __TAURI_INTERNALS__?: unknown;
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as Tauri).isTauri;
  delete (globalThis as Tauri).__TAURI_INTERNALS__;
});

describe('the transport of the browser (no Tauri)', () => {
  it('is HTTP: commands and event streams', async () => {
    expect(detectHost()).toBe('web');
    const calls = stubFetch(
      () => new Response('"ok"', { headers: { 'content-type': 'application/json' } }),
    );
    expect(await call<string>('load_library')).toBe('ok');
    expect(calls[0].url).toBe('api/load_library');

    const stream = stubFetch(
      () =>
        new Response(
          encoder.encode(
            'event: result\ndata: null\n\nevent: message\ndata: {"kind":"done"}\n\nevent: end\ndata: {}\n\n',
          ),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const events: unknown[] = [];
    await callStream<void, unknown>(
      'open_folder',
      { path: '/p' },
      {
        onEvent: (e) => events.push(e),
      },
    );
    await vi.waitFor(() => expect(events).toEqual([{ kind: 'done' }]));
    // the arguments go as they are – no channel object in a request body
    expect(stream[0].init.body).toBe('{"path":"/p"}');
  });

  it('asks the server for images by route, relative to the page', () => {
    expect(imageUrl('thumb', 'ab.cd.256')).toBe('thumb/ab.cd.256');
    expect(imageUrl('photo', 'ab.cd.0')).toBe('photo/ab.cd.0');
  });
});

describe('the transport of the desktop app (Tauri)', () => {
  it('is invoke(), a Channel and the URI schemes', async () => {
    const invoked: { cmd: string; args: Record<string, unknown> }[] = [];
    (globalThis as Tauri).isTauri = true;
    (globalThis as Tauri).__TAURI_INTERNALS__ = {
      invoke: (cmd: string, args: Record<string, unknown>) => {
        invoked.push({ cmd, args });
        return cmd === 'fails'
          ? Promise.reject({ code: 'not_found', message: 'x' })
          : Promise.resolve('ok');
      },
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      convertFileSrc: (path: string, scheme: string) => `${scheme}://localhost/${path}`,
    };
    const fetched = stubFetch(() => new Response('never'));
    expect(detectHost()).toBe('desktop');
    expect(await call<string>('load_library', { a: 1 })).toBe('ok');
    expect(invoked[0]).toEqual({ cmd: 'load_library', args: { a: 1 } });
    await expect(call('fails')).rejects.toEqual({ code: 'not_found', message: 'x' });
    await callStream<string, unknown>('open_folder', { path: '/p' }, { onEvent: () => undefined });
    expect(invoked[2].cmd).toBe('open_folder');
    expect(invoked[2].args['path']).toBe('/p');
    expect(invoked[2].args['onEvent']).toBeDefined();
    // our listening ends: Rust hears which stream it was (A5)
    const giveUp = new AbortController();
    await callStream('open_folder', {}, { onEvent: () => undefined, signal: giveUp.signal });
    giveUp.abort();
    expect(invoked[4]).toEqual({
      cmd: 'cancel_stream',
      args: { streamId: invoked[3].args['streamId'] },
    });
    expect(invoked[3].args['streamId']).not.toBe(invoked[2].args['streamId']);
    expect(fetched).toHaveLength(0);
    expect(imageUrl('thumb', 'c.b.256')).toBe('pcthumb://localhost/c.b.256');
    expect(imageUrl('photo', 'c.b.0')).toBe('pcphoto://localhost/c.b.0');
  });
});
