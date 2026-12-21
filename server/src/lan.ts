import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { ServiceLanAddress } from '../../shared/api.js';
import { type Config, lanAddressSchema } from './config/schema.js';
import type { Logger } from './core/types.js';

const READ_INTERVAL_MS = 30_000;
const STALE_AFTER_MS = 10 * 60_000;
const reportSchema = z.object({
  address: lanAddressSchema,
  interface: z.string().optional(),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
});

/** Host-file I/O runs in the background; resolving a service URL only reads memory. */
export class LanResolver {
  private report: { address: string; updatedAt?: string } | null;
  private state = 'ok';
  private signature: string | null = null;
  private lastRead = -Infinity;
  private pending: Promise<void> | null = null;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly config: Config['lan'],
    private readonly log: Pick<Logger, 'warn'>,
  ) {
    this.report = config && 'address' in config ? { address: config.address } : null;
  }

  start(): void {
    if (!this.config || !('addressFile' in this.config) || this.timer) return;
    void this.refresh();
    // Stat polling also handles atomic replacement of the file in a bind-mounted directory.
    this.timer = setInterval(() => void this.refresh(), 1_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  resolve(template?: string): ServiceLanAddress | undefined {
    if (!template || !this.report) return undefined;
    const { address, updatedAt } = this.report;
    const host = isIP(address) === 6 ? `[${address}]` : address;
    return {
      url: template.replaceAll('{lan}', host),
      stale: this.isStale(),
      updatedAt: updatedAt ?? null,
    };
  }

  /** Coalesced background refresh, also usable for an explicit initial collection. */
  refresh(): Promise<void> {
    this.pending ??= this.read().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private isStale(): boolean {
    return (
      this.report?.updatedAt !== undefined &&
      Date.now() - Date.parse(this.report.updatedAt) > STALE_AFTER_MS
    );
  }

  private transition(state: string): void {
    if (state === this.state) return;
    this.state = state;
    if (state !== 'ok') this.log.warn({ source: 'lan', state }, 'LAN address unavailable or stale');
  }

  private async read(): Promise<void> {
    if (!this.config || !('addressFile' in this.config)) return;
    let statSucceeded = false;
    try {
      const stat = await fs.stat(this.config.addressFile);
      statSucceeded = true;
      const signature = `${stat.mtimeMs}:${stat.ino}:${stat.size}`;
      if (signature === this.signature && Date.now() - this.lastRead < READ_INTERVAL_MS) {
        if (this.report) this.transition(this.isStale() ? 'stale' : 'ok');
        return;
      }
      this.signature = signature;
      this.lastRead = Date.now();
      const text = await fs.readFile(this.config.addressFile, 'utf8');
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        this.report = null;
        this.transition('invalid-json');
        return;
      }
      const parsed = reportSchema.safeParse(value);
      if (!parsed.success) {
        this.report = null;
        this.transition('invalid-report');
        return;
      }
      this.report = parsed.data;
      this.transition(this.isStale() ? 'stale' : 'ok');
    } catch (error) {
      this.report = null;
      if (!statSucceeded) this.signature = null;
      this.transition((error as NodeJS.ErrnoException).code ?? 'unreadable');
    }
  }
}
