/**
 * Images that failed, by address: asked for again after a pause (busy backend → 503, a sleeping
 * NAS), {@link RETRIES} times; `retry=n` makes the browser load them again. A changed photo has a
 * new address (`?v=<mtime>-<size>`) and gets a fresh chance. From comic-commander-tauri
 * `features/grid/cover-retries.ts`.
 */
export const RETRIES = 2;
export const RETRY_MS = 2000;

export class TileRetries {
  private readonly failures = new Map<string, number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  /** The address to load `url` with; `null` = it failed for good. */
  src(url: string): string | null {
    const failed = this.failures.get(url) ?? 0;
    if (failed > RETRIES) return null;
    return failed ? `${url}${url.includes('?') ? '&' : '?'}retry=${failed}` : url;
  }

  /** `again` is called after the pause; never when the image failed for good (`false`). */
  failed(url: string, again: () => void): boolean {
    const failed = (this.failures.get(url) ?? 0) + 1;
    this.failures.set(url, failed);
    if (failed > RETRIES) return false;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      again();
    }, RETRY_MS * failed);
    this.timers.add(timer);
    return true;
  }

  /** The person asked for the folder again: every image gets a fresh chance. */
  clear(): void {
    this.dispose();
    this.failures.clear();
  }

  dispose(): void {
    this.timers.forEach((t) => clearTimeout(t));
    this.timers.clear();
  }
}
