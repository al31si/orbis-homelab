import type { ServiceProbeResult } from '../../shared/api.js';
import type { ServiceDef } from './config/schema.js';
import { errorMessage, httpRequest } from './lib/http.js';

export interface ProbeState {
  result: ServiceProbeResult;
  /** Consecutive failed probes; a service is only flagged after 2 to ride out blips. */
  failures: number;
}

export type ProbeMap = Record<string, ProbeState>;

export async function probeService(
  def: ServiceDef,
  signal?: AbortSignal,
): Promise<ServiceProbeResult> {
  const probe = def.probe;
  if (!probe) throw new Error(`service ${def.id} has no probe`);
  const checkedAt = new Date().toISOString();
  try {
    const res = await httpRequest(probe.url, {
      headers: probe.headers,
      insecureTls: probe.insecureTls,
      timeoutMs: 5000,
      signal,
      headersOnly: true,
    });
    const ok = probe.okStatus
      ? probe.okStatus.includes(res.status)
      : res.status >= 200 && res.status < 400;
    return {
      ok,
      httpStatus: res.status,
      latencyMs: res.latencyMs,
      checkedAt,
      error: ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    return { ok: false, httpStatus: null, latencyMs: null, checkedAt, error: errorMessage(err) };
  }
}

/** Probes every service that declares one, at most `concurrency` at a time. */
export async function probeAll(
  defs: ServiceDef[],
  previous: ProbeMap,
  concurrency = 6,
  signal?: AbortSignal,
): Promise<ProbeMap> {
  // Oldest (and never started) probes go first so a deadline cannot starve the tail.
  const probed = defs
    .filter((d) => d.probe)
    .sort((a, b) =>
      (previous[a.id]?.result.checkedAt ?? '').localeCompare(
        previous[b.id]?.result.checkedAt ?? '',
      ),
    );
  const next: ProbeMap = {};
  for (const def of probed) {
    if (previous[def.id]) next[def.id] = previous[def.id]!;
  }
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (let def = probed[cursor++]; def; def = probed[cursor++]) {
      if (signal?.aborted) break;
      const result = await probeService(def, signal);
      // A deadline interruption has no verdict; leave its old check time and state intact.
      if (signal?.aborted && !result.ok) continue;
      next[def.id] = {
        result,
        failures: result.ok ? 0 : (previous[def.id]?.failures ?? 0) + 1,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, probed.length) }, worker));
  return next;
}
