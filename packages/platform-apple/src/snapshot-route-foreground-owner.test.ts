import { expect, test, vi } from 'vitest';
import { SnapshotSourceError } from '@agent-device/capture-kit/snapshot-source-channel';
import type { SnapshotSourceOutcome } from '@agent-device/capture-kit/snapshot-source-channel';
import { createAppleSnapshotRoute } from './snapshot-route.ts';
import type { SimulatorSnapshotSource } from './snapshot-source-facade.ts';
import {
  bridgeAcquisition,
  bridgePresentingHost,
  ios,
  signal,
  target,
  targetsResolvedBy,
} from './snapshot-route.fixtures.ts';

const resolveRunningApp = vi.hoisted(() =>
  vi.fn<(device: unknown, pid: number) => Promise<string | undefined>>(),
);
vi.mock('./core/app-resolution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./core/app-resolution.ts')>()),
  resolveRunningIosSimulatorAppForPid: resolveRunningApp,
}));

const attachInput = { options: { attachForegroundOwner: true, interactiveOnly: true } } as const;

function routeWith(
  readForegroundOwner: SimulatorSnapshotSource['readForegroundOwner'],
  outcome: SnapshotSourceOutcome = bridgeAcquisition(),
) {
  let now = 0;
  const source = {
    acquire: vi.fn(async () => outcome),
    readForegroundOwner: vi.fn(readForegroundOwner),
    close: vi.fn(async () => {}),
  };
  const route = createAppleSnapshotRoute(
    {
      ...bridgePresentingHost(),
      clock: {
        now: () => now,
        sleep: async (ms: number) => {
          now += ms;
        },
      },
    },
    {
      source,
      targets: targetsResolvedBy(vi.fn(async () => target)),
      systemSurfaceForeground: async () => ({ foreground: 'background' }),
    },
  );
  return { route, source };
}

const unproven = { details: expect.objectContaining({ reason: 'foreground_owner_unproven' }) };

test('the owner capture reads the app the bridge names and reports it', async () => {
  resolveRunningApp.mockResolvedValueOnce('com.example.app');
  const { route, source } = routeWith(async () => ({ pid: 42, windowFillsScreen: true }));

  const result = await route.captureForegroundOwner(ios, attachInput, signal());

  expect(result.foregroundOwnerApp).toEqual({ bundleId: 'com.example.app' });
  expect(resolveRunningApp).toHaveBeenLastCalledWith(ios, 42);
  expect(source.acquire).toHaveBeenCalledWith(expect.objectContaining({ target }));
});

test('the owner capture refuses a windowed owner and an owner that is no app', async () => {
  const windowed = routeWith(async () => ({ pid: 42, windowFillsScreen: false }));
  await expect(
    windowed.route.captureForegroundOwner(ios, attachInput, signal()),
  ).rejects.toMatchObject(unproven);
  expect(windowed.source.acquire).not.toHaveBeenCalled();

  resolveRunningApp.mockResolvedValueOnce(undefined);
  const home = routeWith(async () => ({ pid: 7, windowFillsScreen: true }));
  await expect(home.route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
    unproven,
  );
  expect(home.source.acquire).not.toHaveBeenCalled();
});

test('a bridge refusal during the read refuses instead of falling back', async () => {
  resolveRunningApp.mockResolvedValueOnce('com.example.app');
  const { route } = routeWith(async () => ({ pid: 42, windowFillsScreen: true }), {
    stage: 'failed',
    failure: { kind: 'unsupported', code: 'foreground-owner-changed' },
  });

  await expect(route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
    unproven,
  );
});

test('an empty owner answer from a fresh bridge is retried, and other failures are not', async () => {
  resolveRunningApp.mockResolvedValueOnce('com.example.app');
  const registering = routeWith(
    vi
      .fn<SimulatorSnapshotSource['readForegroundOwner']>()
      .mockRejectedValueOnce(new SnapshotSourceError('unsupported', 'foreground-owner-unavailable'))
      .mockResolvedValue({ pid: 42, windowFillsScreen: true }),
  );
  await expect(
    registering.route.captureForegroundOwner(ios, attachInput, signal()),
  ).resolves.toMatchObject({ foregroundOwnerApp: { bundleId: 'com.example.app' } });
  expect(registering.source.readForegroundOwner).toHaveBeenCalledTimes(2);

  const failing = routeWith(async () => {
    throw new SnapshotSourceError('transport-failure', 'bridge-connection-closed');
  });
  await expect(
    failing.route.captureForegroundOwner(ios, attachInput, signal()),
  ).rejects.toMatchObject({
    details: expect.objectContaining({ cause: 'bridge-connection-closed' }),
  });
  expect(failing.source.readForegroundOwner).toHaveBeenCalledTimes(1);
});
