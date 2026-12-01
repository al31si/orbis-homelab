import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getJson, httpRequest } from '../lib/http.js';
import { probeAll, probeService } from '../probes.js';
import * as httpClient from '../lib/http.js';
import type { ServiceView } from '../../../shared/api.js';
import { parseUpdate } from '../integrations/arr.js';
import { summarize } from '../integrations/qbittorrent.js';
import { createTranslator } from '../i18n/index.js';
import type { ProbeMap } from '../probes.js';
import { buildServiceViews } from '../services.js';
import type { RawContainer } from '../sources/provider.js';
import { servicesFile } from './support/core.js';

const defs = servicesFile([
  {
    id: 'app',
    name: 'App',
    containers: ['app', 'app-db'],
    probe: 'http://app.example.com/health',
  },
  { id: 'host', name: 'Host service', probe: 'http://host.example.com/' },
  { id: 'bare', name: 'Bare link', url: 'https://bare.example.com' },
  { id: 'boxed', name: 'Boxed', containers: ['boxed'] },
]).services;

const container = (name: string, state: RawContainer['state']): RawContainer => ({
  name,
  state,
  image: '',
  uptime: '1 day',
  cpuPercent: 1,
  memoryBytes: 10,
  rxBytesPerSec: 0,
  txBytesPerSec: 0,
  ioReadBytesPerSec: 0,
  ioWriteBytesPerSec: 0,
  ports: '',
});

const probe = (ok: boolean, failures: number): ProbeMap[string] => ({
  result: {
    ok,
    httpStatus: ok ? 200 : null,
    latencyMs: 5,
    checkedAt: '',
    error: ok ? null : 'ECONNREFUSED',
  },
  failures,
});

const views = (containers: RawContainer[] | null, probes: ProbeMap): Record<string, ServiceView> =>
  Object.fromEntries(
    buildServiceViews({ defs, containers, probes, readings: [], t: createTranslator('en') }).map(
      (v) => [v.id, v],
    ),
  );

describe('buildServiceViews', () => {
  it('is up when all containers run and the probe passes', () => {
    const v = views([container('app', 'healthy'), container('app-db', 'running')], {
      app: probe(true, 0),
      host: probe(true, 0),
    });
    expect(v.app?.state).toBe('up');
  });

  it('is down when the primary container is missing, degraded when only a secondary is', () => {
    expect(views([container('app-db', 'running')], {}).app?.state).toBe('down');
    expect(views([container('app', 'running')], {}).app?.state).toBe('degraded');
  });

  it('degrades on unhealthy primary and on repeated probe failures, but not on a single blip', () => {
    const ok = [container('app', 'running'), container('app-db', 'running')];
    expect(
      views([container('app', 'unhealthy'), container('app-db', 'running')], {}).app?.state,
    ).toBe('degraded');
    expect(views(ok, { app: probe(false, 1) }).app?.state).toBe('up');
    expect(views(ok, { app: probe(false, 2) }).app?.state).toBe('degraded');
  });

  it('lets the probe decide for host services and when container data is unavailable', () => {
    expect(views(null, { host: probe(false, 2) }).host?.state).toBe('down');
    expect(views(null, { host: probe(true, 0) }).host?.state).toBe('up');
    expect(views(null, {}).app?.state).toBe('unknown');
  });

  it('marks a service with neither containers nor a probe as not monitored', () => {
    const v = views([], {});
    expect(v.bare).toMatchObject({ monitored: false, state: 'unknown' });
    expect(v.host?.monitored).toBe(true);
    expect(v.boxed?.monitored).toBe(true);
  });

  it('works with no provider data at all (a minimal installation)', () => {
    const v = views(null, { host: probe(true, 0) });
    expect(v.host?.state).toBe('up');
    expect(v.bare?.state).toBe('unknown');
  });
});

describe('integration parsers', () => {
  it('extracts the available arr version', () => {
    expect(parseUpdate([{ message: 'New update is available: v6.4.4.10685' }])).toBe('6.4.4.10685');
    expect(parseUpdate([{ message: 'Indexers unavailable' }])).toBeNull();
  });

  it('classifies qBittorrent torrent states', () => {
    const s = summarize({ connection_status: 'connected', dl_info_speed: 5 }, [
      { state: 'downloading', dlspeed: 5 },
      { state: 'stalledDL' },
      { state: 'stalledUP' },
      { state: 'stoppedUP' },
      { state: 'error' },
    ]);
    expect(s).toMatchObject({
      connected: true,
      downloading: 2,
      seeding: 1,
      paused: 1,
      errored: 1,
      active: 1,
    });
  });
});

describe('probe response streams without a listening socket', () => {
  afterEach(() => vi.restoreAllMocks());

  function reply(status: number, body: string, endless = false) {
    const response = Object.assign(new PassThrough(), { statusCode: status, headers: {} });
    const request = Object.assign(new EventEmitter(), {
      end: () => {
        queueMicrotask(() => {
          callback(response as unknown as http.IncomingMessage);
          if (!response.destroyed) response.write(body);
          if (!endless) response.end();
        });
      },
      destroy: (error?: Error) => {
        response.destroy();
        if (error) request.emit('error', error);
        return request;
      },
    });
    let callback: (res: http.IncomingMessage) => void;
    vi.spyOn(http, 'request').mockImplementation((...args: unknown[]) => {
      callback = args[2] as typeof callback;
      return request as unknown as http.ClientRequest;
    });
    return response;
  }

  const page = (okStatus?: number[]) =>
    servicesFile([{ id: 'page', name: 'Page', probe: { url: 'http://page.invalid', okStatus } }])
      .services[0]!;

  it('accepts 200 with a 70 KB body and destroys the unread response', async () => {
    const response = reply(200, 'x'.repeat(70 * 1024));
    expect(await probeService(page())).toMatchObject({ ok: true, httpStatus: 200 });
    expect(response.destroyed).toBe(true);
    expect(response.readableLength).toBe(0);
  });

  it('settles an endless 200 body at headers', async () => {
    const response = reply(200, '', true);
    const pending = probeService(page());
    // Let headers arrive, then terminate the fake stream so a broken implementation cannot hang.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const interruptedAtHeaders = response.destroyed;
    response.destroy(new Error('body did not finish'));
    const result = await pending;
    expect(result).toMatchObject({ ok: true, httpStatus: 200 });
    expect(interruptedAtHeaders).toBe(true);
  });

  it('keeps the HTTP status for a large 503 response', async () => {
    reply(503, 'x'.repeat(70 * 1024));
    expect(await probeService(page())).toMatchObject({
      ok: false,
      httpStatus: 503,
      error: 'HTTP 503',
    });
  });

  it('respects custom okStatus with a large response', async () => {
    reply(503, 'x'.repeat(70 * 1024));
    expect(await probeService(page([503]))).toMatchObject({ ok: true, httpStatus: 503 });
  });

  it('does not follow redirects and respects an explicit status allowlist', async () => {
    reply(302, '');
    expect(await probeService(page())).toMatchObject({ ok: true, httpStatus: 302 });
    reply(302, '');
    expect(await probeService(page([200]))).toMatchObject({ ok: false, httpStatus: 302 });
  });

  it('preserves JSON size errors and accepts the 8 MB integration limit', async () => {
    const body = JSON.stringify({ value: 'x'.repeat(1100 * 1024) });
    reply(200, body);
    await expect(getJson('http://page.invalid')).rejects.toThrow('response too large');
    reply(200, body);
    await expect(getJson('http://page.invalid', { maxBytes: 64 * 1024 })).rejects.toThrow(
      'response too large',
    );
    reply(200, body);
    await expect(getJson('http://page.invalid', { maxBytes: 8 * 1024 * 1024 })).resolves.toEqual(
      JSON.parse(body),
    );
  });

  it('passes cancellation through to the Node HTTP transport', async () => {
    reply(200, '{}');
    const controller = new AbortController();
    await httpRequest('http://page.invalid', { signal: controller.signal });
    expect(http.request).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ signal: controller.signal }),
      expect.any(Function),
    );
  });
});

describe('probe scheduling at the deadline', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([true, false])(
    'keeps interrupted and unstarted states unchanged (previous result: %s)',
    async (hasPrevious) => {
      const controller = new AbortController();
      const previous: ProbeMap = {
        ...(hasPrevious ? { app: probe(true, 0) } : {}),
        host: probe(false, 1),
      };
      const oldHost = previous.host;
      let began!: () => void;
      const started = new Promise<void>((resolve) => {
        began = resolve;
      });
      const request = vi.spyOn(httpClient, 'httpRequest').mockImplementation((_, opts) => {
        began();
        return new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('ABORT_ERR')), {
            once: true,
          });
        });
      });
      const pending = probeAll(defs, previous, 1, controller.signal);
      await started;
      controller.abort();
      const next = await pending;
      expect(next.app).toBe(previous.app);
      expect(next.host).toBe(oldHost);
      expect(request).toHaveBeenCalledTimes(1);
      expect(await probeAll(defs, next, 1, controller.signal)).toEqual(next);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );
});

describe('slow healthy probes during repeated wide outages', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('never counts deadline interruptions as failures and eventually gets verdicts for every service', async () => {
    vi.useFakeTimers();
    const outage = servicesFile(
      Array.from({ length: 20 }, (_, i) => ({
        id: i === 17 ? 'healthy' : `dead-${i}`,
        name: `Service ${i}`,
        probe: `http://${i === 17 ? 'healthy' : `dead-${i}`}.invalid/`,
      })),
    ).services;
    let healthyInterruptions = 0;
    vi.spyOn(httpClient, 'httpRequest').mockImplementation((url, opts = {}) => {
      const healthy = url.includes('healthy');
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => {
            opts.signal?.removeEventListener('abort', abort);
            if (healthy) resolve({ status: 200, body: '', headers: {}, latencyMs: 4000 });
            else reject(new Error('timeout after 5000 ms'));
          },
          healthy ? 4000 : opts.timeoutMs,
        );
        const abort = () => {
          clearTimeout(timer);
          if (healthy) healthyInterruptions += 1;
          reject(new Error('ABORT_ERR'));
        };
        opts.signal?.addEventListener('abort', abort, { once: true });
      });
    });
    let previous: ProbeMap = {};
    for (let round = 0; round < 6; round += 1) {
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 12_000);
      const pending = probeAll(outage, previous, 6, controller.signal);
      await vi.advanceTimersByTimeAsync(12_000);
      previous = await pending;
      clearTimeout(deadline);
      expect(previous.healthy?.result.ok).not.toBe(false);
      expect(previous.healthy?.failures ?? 0).toBe(0);
    }
    expect(healthyInterruptions).toBeGreaterThan(0);
    expect(previous.healthy?.result.ok).toBe(true);
    expect(Object.keys(previous)).toHaveLength(outage.length);
    for (const def of outage.filter((s) => s.id !== 'healthy')) {
      expect(previous[def.id]?.failures).toBeGreaterThanOrEqual(2);
    }
  });
});
