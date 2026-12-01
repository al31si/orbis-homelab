import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as loader from '../config/loader.js';
import { ExtensionHost } from '../extensions/host.js';
import { buildApp } from '../server.js';
import { createInstance, makeConfig } from './helpers/fixtures.js';

vi.mock('../config/loader.js', async (original) => ({
  ...(await original<object>()),
  loadEnv: vi.fn(),
  loadConfig: vi.fn(),
}));
vi.mock('../extensions/host.js', () => ({ ExtensionHost: { load: vi.fn() } }));
vi.mock('../server.js', () => ({ buildApp: vi.fn() }));

afterEach(() => {
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
});

async function boot() {
  vi.useFakeTimers();
  const { ControlCenter } = await import('../control-center.js');
  const { PushService } = await import('../push.js');
  const { env, dataDir } = createInstance();
  const config = makeConfig({
    push: { enabled: true, subject: 'mailto:ops@example.com' },
    alerts: { graceSeconds: 0 },
  });
  vi.mocked(loader.loadEnv).mockReturnValue(env);
  vi.mocked(loader.loadConfig).mockResolvedValue({ config, services: { services: [] } });
  vi.mocked(ExtensionHost.load).mockImplementation(async ({ core }) => {
    core.reportExtensionFailure('broken', 'test failure');
    return {} as ExtensionHost;
  });
  let resolveClose!: () => void;
  let rejectClose!: (err: Error) => void;
  const close = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        resolveClose = resolve;
        rejectClose = reject;
      }),
  );
  const app = { close, log: { info: vi.fn(), error: vi.fn() } };
  vi.mocked(buildApp).mockReturnValue({
    app,
    listen: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof buildApp>);
  const createCore = vi.spyOn(ControlCenter, 'create');
  const createPush = vi.spyOn(PushService, 'create');
  const exit = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as typeof process.exit);
  const handlers = new Map<string, () => void>();
  const originalOn = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation((event, listener) => {
    if (event === 'SIGTERM' || event === 'SIGINT') handlers.set(event, listener);
    else originalOn(event, listener);
    return process;
  });
  await import('../index.js');
  await vi.waitFor(() => expect(handlers.size).toBe(2));
  const core = await createCore.mock.results[0]!.value;
  const push = await createPush.mock.results[0]!.value;
  await core.flush();
  return {
    core,
    push,
    handlers,
    close,
    closeApp: () => resolveClose(),
    rejectClose: (err: Error) => rejectClose(err),
    exit,
    app,
    dataDir,
  };
}

it.each(['SIGTERM', 'SIGINT'] as const)(
  '%s saves pending subscriptions and alert state before exiting, even with a second signal',
  async (signal) => {
    const { core, push, handlers, close, closeApp, exit, dataDir } = await boot();
    await vi.advanceTimersByTimeAsync(15_000);
    const stop = vi.spyOn(core, 'stop');
    const subscription = {
      endpoint: 'https://web.push.apple.com/pending',
      keys: { p256dh: 'k', auth: 'a' },
    };
    push.add(subscription);
    handlers.get(signal)!();
    handlers.get(signal === 'SIGTERM' ? 'SIGINT' : 'SIGTERM')!();
    expect(stop).toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    // An HTTP request finishing during close must also be included in the final save.
    push.add({ ...subscription, endpoint: 'https://web.push.apple.com/closing' });
    closeApp();
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    const subscriptions = JSON.parse(await readFile(path.join(dataDir, 'push.json'), 'utf8'));
    const state = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'));
    expect(subscriptions.subscriptions).toHaveLength(2);
    expect(state.events[0].kind).toBe('alert-raised');
    expect(state.alerts['monitor:extension:broken']).toBeDefined();
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  },
);

it('flushes a pending subscription before exit even when HTTP close hangs', async () => {
  const { core, push, handlers, rejectClose, exit, app, dataDir } = await boot();
  const flush = vi.spyOn(push, 'flush');
  const savedBeforeExit: unknown[] = [];
  exit.mockImplementation((() => {
    try {
      savedBeforeExit.push(readFileSync(path.join(dataDir, 'push.json'), 'utf8'));
    } catch (err) {
      savedBeforeExit.push(err);
    }
  }) as typeof process.exit);
  handlers.get('SIGTERM')!();
  await vi.advanceTimersByTimeAsync(1999);
  expect(flush).not.toHaveBeenCalled();
  expect(exit).not.toHaveBeenCalled();
  push.add({ endpoint: 'https://web.push.apple.com/pending', keys: { p256dh: 'k', auth: 'a' } });
  handlers.get('SIGINT')!();
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 1500 });
  expect(savedBeforeExit[0]).toEqual(expect.any(String));
  expect(flush).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(app.log.error).toHaveBeenCalledWith(
    { err: 'Error: HTTP close timed out' },
    'HTTP close failed',
  );
  expect(JSON.parse(savedBeforeExit[0] as string).subscriptions).toHaveLength(1);
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    rejectClose(new Error('late close failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(unhandled).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledTimes(1);
  } finally {
    process.off('unhandledRejection', unhandled);
    core.stop();
  }
});

it.each([false, true])(
  'bounds store flush to three seconds after close (stuck close: %s)',
  async (stuckClose) => {
    const { core, push, handlers, closeApp, exit, app } = await boot();
    const saveSubscriptions = vi.spyOn(push, 'flush');
    vi.spyOn(core, 'flush').mockImplementation(() => new Promise(() => {}));
    handlers.get('SIGTERM')!();
    if (stuckClose) await vi.advanceTimersByTimeAsync(2000);
    else closeApp();
    await vi.advanceTimersByTimeAsync(2999);
    expect(exit).not.toHaveBeenCalled();
    handlers.get('SIGINT')!();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(app.log.error).toHaveBeenCalledWith(
      { err: 'Error: shutdown store flush timed out' },
      'shutdown failed',
    );
    // Fake time can reach the deadline before real filesystem I/O has settled.
    await saveSubscriptions.mock.results[0]!.value;
  },
);

it('logs a failed store flush and still saves the other store before exiting', async () => {
  const { core, push, handlers, closeApp, exit, app, dataDir } = await boot();
  vi.spyOn(core, 'flush').mockRejectedValue(new Error('disk full'));
  push.add({ endpoint: 'https://web.push.apple.com/pending', keys: { p256dh: 'k', auth: 'a' } });
  handlers.get('SIGTERM')!();
  closeApp();
  await vi.waitFor(() => expect(exit).toHaveBeenCalled());
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(app.log.error).toHaveBeenCalledWith(
    { err: 'Error: disk full' },
    'shutdown store flush failed',
  );
  const saved = JSON.parse(await readFile(path.join(dataDir, 'push.json'), 'utf8'));
  expect(saved.subscriptions).toHaveLength(1);
});
