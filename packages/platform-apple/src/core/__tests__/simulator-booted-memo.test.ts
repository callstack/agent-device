import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  ensureBootedSimulator,
  markSimulatorBooted,
  readSimulatorBootState,
  SIMULATOR_BOOTED_MEMO_TTL_MS,
  wasSimulatorRecentlyObservedBooted,
} from '../simulator.ts';
import { runXcrun } from '../tool-provider.ts';

vi.mock('../tool-provider.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tool-provider.ts')>()),
  runAppleToolCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
  runXcrun: vi.fn(),
}));

const mockRunXcrun = vi.mocked(runXcrun);

const simulator: DeviceInfo = {
  platform: 'apple',
  id: 'sim-1',
  name: 'iPhone 17 Pro',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

function bootedListResult() {
  return {
    stdout: JSON.stringify({
      devices: { 'iOS 26.2': [{ udid: 'sim-1', state: 'Booted' }] },
    }),
    stderr: '',
    exitCode: 0,
  };
}

function countSimctlListCalls(): number {
  return mockRunXcrun.mock.calls.filter(([args]) => args.includes('list')).length;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000 });
  mockRunXcrun.mockReset();
  mockRunXcrun.mockImplementation(async () => bootedListResult());
});

afterEach(() => {
  vi.useRealTimers();
});

test('ensureBootedSimulator skips the state listing within the booted memo TTL', async () => {
  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(1);

  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(1);

  vi.advanceTimersByTime(SIMULATOR_BOOTED_MEMO_TTL_MS + 1);
  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(2);
});

test('markSimulatorBooted seeds the memo so the first boot check skips the listing', async () => {
  markSimulatorBooted(simulator);

  expect(wasSimulatorRecentlyObservedBooted(simulator)).toBe(true);

  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(0);
});

test('booted memo is scoped per simulator set path', async () => {
  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(1);

  await ensureBootedSimulator({ ...simulator, simulatorSetPath: '/custom/set' });
  expect(countSimctlListCalls()).toBe(2);
});

test(
  'process memo test setup clears simulator boot memo: seed',
  { concurrent: false },
  async () => {
    markSimulatorBooted(simulator);

    await ensureBootedSimulator(simulator);

    expect(countSimctlListCalls()).toBe(0);
  },
);

test(
  'process memo test setup clears simulator boot memo: verify',
  { concurrent: false },
  async () => {
    await ensureBootedSimulator(simulator);

    expect(countSimctlListCalls()).toBe(1);
  },
);

test('a boot stays the proof of its own request only', async () => {
  let ownRequest = true;
  markSimulatorBooted(simulator, () => ownRequest);

  vi.advanceTimersByTime(60_000);
  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(0);

  ownRequest = false;
  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(1);
});

test('a simulator seen off loses the proof of the request that booted it', async () => {
  mockRunXcrun.mockImplementation(async () => ({
    stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state: 'Shutdown' }] } }),
    stderr: '',
    exitCode: 0,
  }));
  markSimulatorBooted(simulator, () => true);

  await readSimulatorBootState(simulator, { timeoutMs: 1_000 });

  expect(wasSimulatorRecentlyObservedBooted(simulator)).toBe(false);
});

test('repeated memo hits expire and recover an externally stopped simulator', async () => {
  let state = 'Booted';
  mockRunXcrun.mockImplementation(async (args) => {
    if (args.includes('list'))
      return {
        stdout: JSON.stringify({ devices: { ios: [{ udid: 'sim-1', state }] } }),
        stderr: '',
        exitCode: 0,
      };
    if (args.includes('boot')) state = 'Booted';
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  await ensureBootedSimulator(simulator);
  state = 'Shutdown';
  for (let i = 0; i < 4; i++) {
    vi.advanceTimersByTime(SIMULATOR_BOOTED_MEMO_TTL_MS / 4);
    await ensureBootedSimulator(simulator);
  }
  expect(countSimctlListCalls()).toBeGreaterThan(1);
  expect(mockRunXcrun.mock.calls.some(([args]) => args.includes('boot'))).toBe(true);
  const reads = countSimctlListCalls();
  await ensureBootedSimulator(simulator);
  expect(countSimctlListCalls()).toBe(reads);
});
