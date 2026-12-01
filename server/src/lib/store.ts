import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../core/types.js';

/** Small JSON file persisted atomically (tmp + rename). Writes are coalesced. */
export class JsonStore<T> {
  private value: T;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();
  private retryDelay = 0;

  private constructor(
    private readonly file: string,
    initial: T,
    private readonly mode: number,
    private readonly log?: Pick<Logger, 'warn'>,
  ) {
    this.value = initial;
  }

  static async open<T>(
    file: string,
    fallback: T,
    mode = 0o600,
    log?: Pick<Logger, 'warn'>,
  ): Promise<JsonStore<T>> {
    await mkdir(path.dirname(file), { recursive: true });
    let initial = fallback;
    try {
      initial = { ...fallback, ...JSON.parse(await readFile(file, 'utf8')) } as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Corrupt file: keep it for inspection and start from the fallback.
        await rename(file, `${file}.corrupt-${Date.now()}`).catch(() => undefined);
      }
    }
    return new JsonStore(file, initial, mode, log);
  }

  get(): T {
    return this.value;
  }

  /** Mutates the value in place through `fn` and schedules a write. */
  update(fn: (value: T) => void): void {
    fn(this.value);
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => undefined);
    }, this.retryDelay || 2000);
    this.timer.unref();
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const attempt = this.writing.then(async () => {
      const data = JSON.stringify(this.value);
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, data, { mode: this.mode });
      await rename(tmp, this.file);
      if (this.retryDelay) {
        this.retryDelay = 0;
        // A newer update may be waiting on an old retry delay.
        if (this.timer) {
          clearTimeout(this.timer);
          this.timer = null;
          this.schedule();
        }
      }
    });
    // Keep the queue usable while preserving rejection for explicit flush callers.
    this.writing = attempt.catch((err: unknown) => {
      this.retryDelay = Math.min(this.retryDelay ? this.retryDelay * 2 : 2000, 60_000);
      // Updates during an in-flight write must not shorten the retry backoff.
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      this.schedule();
      this.log?.warn({ file: this.file, err: String(err) }, 'store write failed; retry scheduled');
    });
    return attempt;
  }
}
