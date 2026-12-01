import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFile, rename } from 'node:fs/promises';
import { JsonStore } from '../lib/store.js';

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' })),
  writeFile: vi.fn(),
  rename: vi.fn(),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(writeFile).mockReset().mockResolvedValue(undefined);
  vi.mocked(rename).mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

const diskFull = new Error('disk full');

describe('JsonStore write recovery', () => {
  it('reports write failures through the supplied logger', async () => {
    const log = { warn: vi.fn() };
    const store = await JsonStore.open('/data/state.json', { value: 0 }, 0o600, log);
    vi.mocked(writeFile).mockRejectedValueOnce(diskFull);
    await expect(store.flush()).rejects.toThrow('disk full');
    expect(log.warn).toHaveBeenCalledWith(
      { file: '/data/state.json', err: 'Error: disk full' },
      'store write failed; retry scheduled',
    );
  });

  it('keeps explicit rejection visible and lets the next flush save the latest value', async () => {
    const store = await JsonStore.open('/data/state.json', { value: 0 });
    vi.mocked(writeFile).mockRejectedValueOnce(diskFull);
    store.update((s) => {
      s.value = 1;
    });
    await expect(store.flush()).rejects.toThrow('disk full');
    store.update((s) => {
      s.value = 2;
    });
    await expect(store.flush()).resolves.toBeUndefined();
    expect(writeFile).toHaveBeenLastCalledWith('/data/state.json.tmp', '{"value":2}', {
      mode: 0o600,
    });
    expect(rename).toHaveBeenCalledWith('/data/state.json.tmp', '/data/state.json');
  });

  it('retries a failed scheduled save without another update or an unhandled rejection', async () => {
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const store = await JsonStore.open('/data/state.json', { value: 0 });
    vi.mocked(writeFile).mockRejectedValueOnce(diskFull);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      store.update((s) => {
        s.value = 1;
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(writeFile).toHaveBeenCalledTimes(1);
      expect(timeout.mock.results.at(-1)?.value.hasRef()).toBe(false);
      await vi.advanceTimersByTimeAsync(1999);
      expect(writeFile).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(unhandled).not.toHaveBeenCalled();
      expect(writeFile).toHaveBeenCalledTimes(2);
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('backs off retries to 60 seconds without updates shortening the delay, then resets on success', async () => {
    const log = { warn: vi.fn() };
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    const store = await JsonStore.open('/data/state.json', { value: 0 }, 0o600, log);
    vi.mocked(writeFile).mockRejectedValue(diskFull);
    await expect(store.flush()).rejects.toThrow('disk full');
    let attempts = 1;
    for (const delay of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      store.update((s) => {
        s.value += 1;
      });
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(writeFile).toHaveBeenCalledTimes(attempts);
      expect(timeout.mock.results.at(-1)?.value.hasRef()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(writeFile).toHaveBeenCalledTimes(++attempts);
      expect(log.warn).toHaveBeenCalledTimes(attempts);
      expect(vi.getTimerCount()).toBe(1);
    }
    // Explicit flush bypasses the 60 s retry timer, and success resets the delay.
    vi.mocked(writeFile).mockResolvedValue(undefined);
    await store.flush();
    expect(writeFile).toHaveBeenCalledTimes(++attempts);
    expect(writeFile).toHaveBeenLastCalledWith('/data/state.json.tmp', '{"value":7}', {
      mode: 0o600,
    });
    vi.mocked(writeFile).mockRejectedValueOnce(diskFull);
    store.update((s) => {
      s.value = 8;
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeFile).toHaveBeenCalledTimes(++attempts);
    await vi.advanceTimersByTimeAsync(1999);
    expect(writeFile).toHaveBeenCalledTimes(attempts);
    await vi.advanceTimersByTimeAsync(1);
    expect(writeFile).toHaveBeenCalledTimes(attempts + 1);
    expect(writeFile).toHaveBeenLastCalledWith('/data/state.json.tmp', '{"value":8}', {
      mode: 0o600,
    });
  });

  it('applies backoff to an update arriving during a failed retry', async () => {
    const store = await JsonStore.open('/data/state.json', { value: 0 });
    vi.mocked(writeFile).mockRejectedValueOnce(diskFull);
    await expect(store.flush()).rejects.toThrow('disk full');
    let rejectWrite!: (err: Error) => void;
    vi.mocked(writeFile).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectWrite = reject;
        }),
    );
    await vi.advanceTimersByTimeAsync(2000);
    store.update((s) => {
      s.value = 9;
    });
    rejectWrite(diskFull);
    await vi.advanceTimersByTimeAsync(3999);
    expect(writeFile).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(writeFile).toHaveBeenCalledTimes(3);
    expect(writeFile).toHaveBeenLastCalledWith('/data/state.json.tmp', '{"value":9}', {
      mode: 0o600,
    });
  });

  it('coalesces updates and retries a failed atomic rename with the latest state', async () => {
    const store = await JsonStore.open('/data/state.json', { value: 0 }, 0o640);
    vi.mocked(rename).mockRejectedValueOnce(diskFull);
    store.update((s) => {
      s.value = 1;
    });
    store.update((s) => {
      s.value = 2;
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeFile).toHaveBeenCalledTimes(1);
    store.update((s) => {
      s.value = 3;
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenLastCalledWith('/data/state.json.tmp', '{"value":3}', {
      mode: 0o640,
    });
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('serializes writes and does not lose a newer update when an in-flight write fails', async () => {
    const store = await JsonStore.open('/data/state.json', { value: 0 });
    let rejectWrite!: (err: Error) => void;
    vi.mocked(writeFile).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectWrite = reject;
        }),
    );
    store.update((s) => {
      s.value = 1;
    });
    const first = expect(store.flush()).rejects.toThrow('disk full');
    await vi.advanceTimersByTimeAsync(0);
    store.update((s) => {
      s.value = 2;
    });
    const second = store.flush();
    expect(writeFile).toHaveBeenCalledTimes(1);
    rejectWrite(diskFull);
    await first;
    await expect(second).resolves.toBeUndefined();
    expect(writeFile).toHaveBeenLastCalledWith('/data/state.json.tmp', '{"value":2}', {
      mode: 0o600,
    });
  });
});
