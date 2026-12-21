import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LanResolver } from '../lan.js';
import { silentLog, tempDir, writeFile } from './support/core.js';

const template = 'http://{lan}:8096';
const now = new Date('2026-12-16T10:00:00Z');

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('LAN address resolution', () => {
  it.each([
    ['192.168.1.3', 'http://192.168.1.3:8096'],
    ['2001:db8::3', 'http://[2001:db8::3]:8096'],
    ['server.home.arpa', 'http://server.home.arpa:8096'],
  ])('resolves static address %s', (address, url) => {
    const lan = new LanResolver({ address }, silentLog);
    expect(lan.resolve(template)).toEqual({ url, stale: false, updatedAt: null });
    expect(lan.resolve()).toBeUndefined();
  });

  it('omits the URL without a configured source or an initial file reading', () => {
    expect(new LanResolver(undefined, silentLog).resolve(template)).toBeUndefined();
    expect(
      new LanResolver({ addressFile: '/missing' }, silentLog).resolve(template),
    ).toBeUndefined();
  });

  it('reads the file, retains its time and brackets IPv6', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const addressFile = writeFile(
      tempDir(),
      'lan.json',
      JSON.stringify({
        address: '2001:db8::3',
        interface: 'eno1',
        updatedAt: now.toISOString(),
      }),
    );
    const lan = new LanResolver({ addressFile }, silentLog);
    await lan.refresh();
    expect(lan.resolve(template)).toEqual({
      url: 'http://[2001:db8::3]:8096',
      stale: false,
      updatedAt: now.toISOString(),
    });
    vi.setSystemTime(now.getTime() + 600_001);
    expect(lan.resolve(template)).toMatchObject({ stale: true, updatedAt: now.toISOString() });
  });

  it.each([
    '{invalid',
    '{}',
    '{"address":"http://bad"}',
    '{"address":"192.168.1.999"}',
    '{"address":"192.168.1.3","updatedAt":"yesterday"}',
    'null',
  ])('omits an invalid file (%s) and warns once per failure state', async (content) => {
    const addressFile = writeFile(tempDir(), 'lan.json', content);
    const warn = vi.fn();
    const lan = new LanResolver({ addressFile }, { ...silentLog, warn });
    await lan.refresh();
    await lan.refresh();
    expect(lan.resolve(template)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('handles missing and unreadable files without throwing', async () => {
    const dir = tempDir();
    for (const addressFile of [path.join(dir, 'missing.json'), dir]) {
      const warn = vi.fn();
      const lan = new LanResolver({ addressFile }, { ...silentLog, warn });
      await lan.refresh();
      await lan.refresh();
      expect(lan.resolve(template)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  it('caches read failures too and logs stale only when the state changes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const addressFile = writeFile(
      tempDir(),
      'lan.json',
      JSON.stringify({
        address: '192.168.1.3',
        updatedAt: now.toISOString(),
      }),
    );
    const warn = vi.fn();
    const lan = new LanResolver({ addressFile }, { ...silentLog, warn });
    await lan.refresh();
    vi.setSystemTime(now.getTime() + 600_001);
    await lan.refresh();
    await lan.refresh();
    expect(warn).toHaveBeenCalledTimes(1);
    const read = vi
      .spyOn(fs, 'readFile')
      .mockRejectedValue(Object.assign(new Error(), { code: 'EACCES' }));
    vi.setSystemTime(now.getTime() + 630_001);
    await lan.refresh();
    await lan.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(lan.resolve(template)).toBeUndefined();
  });

  it('caches reads for 30 seconds, but reads immediately when the file is replaced', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const dir = tempDir();
    const addressFile = writeFile(dir, 'lan.json', '{"address":"192.168.1.3"}');
    const read = vi.spyOn(fs, 'readFile');
    const lan = new LanResolver({ addressFile }, silentLog);
    await lan.refresh();
    vi.setSystemTime(now.getTime() + 29_999);
    await lan.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(now.getTime() + 30_000);
    await lan.refresh();
    expect(read).toHaveBeenCalledTimes(2);
    const replacement = writeFile(dir, 'next.json', '{"address":"192.168.1.4"}');
    await fs.rename(replacement, addressFile);
    await lan.refresh();
    expect(read).toHaveBeenCalledTimes(3);
    expect(lan.resolve(template)?.url).toBe('http://192.168.1.4:8096');
  });

  it('clears a previously good address on failure and warns again after recovery', async () => {
    const addressFile = writeFile(tempDir(), 'lan.json', '{"address":"192.168.1.3"}');
    const warn = vi.fn();
    const lan = new LanResolver({ addressFile }, { ...silentLog, warn });
    await lan.refresh();
    await fs.unlink(addressFile);
    await lan.refresh();
    await lan.refresh();
    expect(lan.resolve(template)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    await fs.writeFile(addressFile, '{"address":"192.168.1.4"}');
    await lan.refresh();
    expect(lan.resolve(template)?.url).toContain('192.168.1.4');
    await fs.unlink(addressFile);
    await lan.refresh();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('never waits for file I/O when resolving and coalesces overlapping refreshes', async () => {
    const addressFile = writeFile(tempDir(), 'lan.json', '{"address":"192.168.1.3"}');
    let finish!: (value: string) => void;
    const read = vi.spyOn(fs, 'readFile').mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const lan = new LanResolver({ addressFile }, silentLog);
    const first = lan.refresh();
    const second = lan.refresh();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(lan.resolve(template)).toBeUndefined();
    finish('{"address":"192.168.1.3"}');
    await Promise.all([first, second]);
    expect(lan.resolve(template)?.url).toContain('192.168.1.3');
  });

  it('refreshes in the background and stops its timer', async () => {
    vi.useFakeTimers();
    const stat = vi
      .spyOn(fs, 'stat')
      .mockRejectedValue(Object.assign(new Error(), { code: 'ENOENT' }));
    const lan = new LanResolver({ addressFile: '/lan/lan.json' }, silentLog);
    lan.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stat.mock.calls.length).toBeGreaterThan(1);
    lan.stop();
    const calls = stat.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stat).toHaveBeenCalledTimes(calls);
  });
});
