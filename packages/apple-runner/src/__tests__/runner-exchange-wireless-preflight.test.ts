import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { clearDeviceTunnelIpCache } from '../runner-command-route.ts';
import { executeRunnerExchange } from '../runner-exchange.ts';
import { appleRunnerTestHost } from '../test-host.ts';
import { makeRunnerSession } from './runner-session-fixtures.ts';
import {
  iosDevice,
  iosSimulator,
  runnerTransportResponse,
  usbmuxDeviceUnattachedError,
} from './runner-transport.fixtures.ts';

const usb = vi.hoisted(() => vi.fn());
vi.mock('../runner-usbmux.ts', async (original) => ({
  ...(await original<typeof import('../runner-usbmux.ts')>()),
  usbmuxRunnerTransport: { postCommand: usb },
}));

const reply = () => runnerTransportResponse('{"ok":true,"data":{}}');

function tap(timeoutMs: number, device = iosDevice) {
  return executeRunnerExchange(
    device,
    makeRunnerSession({ device }),
    { command: 'tap', x: 10, y: 10 },
    undefined,
    timeoutMs,
    async () => {},
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  usb.mockReset().mockRejectedValue(usbmuxDeviceUnattachedError());
});

afterEach(() => {
  clearDeviceTunnelIpCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test.each([5_000, 1_300])(
  'wireless uptime shares time with lookup within a %i ms command',
  async (budget) => {
    const tunnel = vi.fn(async () => {
      vi.advanceTimersByTime(800);
      return { tunnelIp: '::1' };
    });
    appleRunnerTestHost.update({
      resolveIosPhysicalDeviceControl: (device) => ({
        ...appleRunnerTestHost.defaults().resolveIosPhysicalDeviceControl(device),
        resolveTunnel: tunnel,
      }),
    });
    const commands: string[] = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { command } = JSON.parse(String(init.body));
      commands.push(command);
      if (command === 'uptime') vi.advanceTimersByTime(350);
      return reply();
    });
    await tap(budget);
    const probeLimit = Math.min(2_000, budget);
    assert.deepEqual(tunnel.mock.calls, [[iosDevice, probeLimit]]);
    assert.deepEqual(commands, ['uptime', 'tap']);
    assert.deepEqual(timeout.mock.calls, [[probeLimit - 800], [budget - 1_150]]);
  },
);

test('wireless refusal stops retrying after one second without sending the tap', async () => {
  appleRunnerTestHost.update({
    resolveIosPhysicalDeviceControl: (device) => ({
      ...appleRunnerTestHost.defaults().resolveIosPhysicalDeviceControl(device),
      resolveTunnel: async () => ({ tunnelIp: '::1' }),
    }),
  });
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const commands: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    commands.push(JSON.parse(String(init.body)).command);
    throw new Error('listener unavailable');
  });
  const start = Date.now();
  const rejected = assert.rejects(tap(5_000));
  await vi.runAllTimersAsync();
  await rejected;
  assert.ok(commands.length > 0 && commands.every((command) => command === 'uptime'));
  assert.equal(Date.now() - start, 1_000);
  const [first, ...retries] = timeout.mock.calls;
  assert.deepEqual(first, [2_000]);
  assert.ok(retries.length > 0 && retries.every(([ms]) => ms <= 1_000));
});

test('a cabled runner keeps the normal probe limit', async () => {
  usb.mockImplementation(async () => reply());
  await tap(5_000);
  assert.deepEqual(
    usb.mock.calls.map((call) => call[3]),
    [1_000, 5_000],
  );
});

test('a simulator keeps the normal probe limit', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  vi.stubGlobal('fetch', async () => reply());
  await tap(5_000, iosSimulator);
  assert.deepEqual(timeout.mock.calls, [[1_000], [5_000]]);
});

test('a stale cached tunnel can refresh after the retry window within the first probe', async () => {
  let cached = false;
  const tunnel = vi.fn(async () => {
    if (!cached) return { tunnelIp: '::1' };
    vi.advanceTimersByTime(200);
    return { tunnelIp: '::2' };
  });
  appleRunnerTestHost.update({
    resolveIosPhysicalDeviceControl: (device) => ({
      ...appleRunnerTestHost.defaults().resolveIosPhysicalDeviceControl(device),
      resolveTunnel: tunnel,
    }),
  });
  vi.stubGlobal('fetch', async () => reply());
  await tap(5_000);
  cached = true;
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const commands: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    commands.push(JSON.parse(String(init.body)).command);
    if (String(url).includes('[::1]')) {
      vi.advanceTimersByTime(1_200);
      throw new Error('stale address');
    }
    assert.match(String(url), /\[::2\]/);
    return reply();
  });
  await tap(5_000);
  assert.deepEqual(tunnel.mock.calls, [
    [iosDevice, 2_000],
    [iosDevice, 800],
  ]);
  assert.deepEqual(timeout.mock.calls, [[2_000], [600], [3_600]]);
  assert.deepEqual(commands, ['uptime', 'uptime', 'tap']);
});

test('a silent wireless listener gets one two-second probe and no tap', async () => {
  appleRunnerTestHost.update({
    resolveIosPhysicalDeviceControl: (device) => ({
      ...appleRunnerTestHost.defaults().resolveIosPhysicalDeviceControl(device),
      resolveTunnel: async () => ({ tunnelIp: '::1' }),
    }),
  });
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms);
    return controller.signal;
  });
  const commands: string[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    commands.push(JSON.parse(String(init.body)).command);
    return new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
  });
  const start = Date.now();
  const rejected = assert.rejects(tap(5_000));
  await vi.runAllTimersAsync();
  await rejected;
  assert.deepEqual(commands, ['uptime']);
  assert.equal(Date.now() - start, 2_000);
});
