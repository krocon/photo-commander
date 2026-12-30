import { Channel, invoke } from '@tauri-apps/api/core';
import { cancelled, toFsError } from '../errors/fs-error';
import { detectHost } from './host';
import { httpCall, httpStream } from './http';

/**
 * The way to the backend for the facades in `core/` – never used by components or stores. Two
 * transports behind the same commands (A5): `invoke()` in the desktop app, HTTP in a browser
 * (`http.ts`). **The only place that calls `invoke()` and creates a `Channel`.** Every rejection
 * is an `FsError`. From comic-commander-tauri `core/backend/call.ts`, streams can be cancelled.
 */
export async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (detectHost() === 'web') return httpCall<T>(command, args);
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    throw toFsError(e);
  }
}

/** Streams of this window; Rust ends the one `cancel_stream` names. */
let streams = 0;

export interface StreamOptions<E> {
  onEvent: (event: E) => void;
  /** The events stopped although the run was not over – only a network connection can do that. */
  onLost?: () => void;
  /** Ends **our** listening (A5); after the abort neither `onEvent` nor `onLost` is called. */
  signal?: AbortSignal;
}

/** A command that reports events (`onEvent` is its `Channel` in Rust). */
export async function callStream<T, E>(
  command: string,
  args: Record<string, unknown>,
  { onEvent, onLost = () => undefined, signal }: StreamOptions<E>,
): Promise<T> {
  if (signal?.aborted) throw cancelled();
  if (detectHost() === 'web') return httpStream<T, E>(command, args, onEvent, onLost, signal);
  const streamId = ++streams;
  const channel = new Channel<E>();
  channel.onmessage = (event) => {
    if (!signal?.aborted) onEvent(event);
  };
  signal?.addEventListener(
    'abort',
    () => void invoke('cancel_stream', { streamId }).catch(() => undefined),
    { once: true },
  );
  const answer = await call<T>(command, { ...args, streamId, onEvent: channel });
  if (signal?.aborted) throw cancelled();
  return answer;
}
