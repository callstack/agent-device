import { expect, test, vi } from 'vitest';
import { SnapshotSourceError } from '@agent-device/capture-kit/snapshot-source-channel';
import type { SnapshotSourceOutcome } from '@agent-device/capture-kit/snapshot-source-channel';
import { IOS_SYSTEM_SURFACE_HOSTS } from '@agent-device/contracts/ios-system-surface';
import { createAppleSnapshotRoute } from './snapshot-route.ts';
import type { SimulatorSnapshotSource } from './snapshot-source-facade.ts';
import type { SimulatorSnapshotTarget } from './snapshot-target.ts';
import {
  bridgeAcquisition,
  bridgePresentingHost,
  ios,
  signal,
  target,
  targetsResolvedBy,
} from './snapshot-route.fixtures.ts';

const appsForPid = vi.hoisted(() =>
  vi.fn<(device: unknown, pid: number) => Promise<string[]>>(async () => ['com.example.app']),
);
vi.mock('./core/app-resolution.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./core/app-resolution.ts')>()),
  listRunningIosSimulatorAppsForPid: appsForPid,
}));

const attachInput = { options: { attachForegroundOwner: true, interactiveOnly: true } } as const;
const fullScreenOwner = async () => ({ pid: 42, windowGeometry: 'fullScreen' as const });

function routeWith(
  readForegroundOwner: NonNullable<SimulatorSnapshotSource['readForegroundOwner']> | undefined,
  outcome: SnapshotSourceOutcome = bridgeAcquisition(),
  resolvedTarget: SimulatorSnapshotTarget = target,
) {
  let now = 0;
  const source: SimulatorSnapshotSource = {
    acquire: vi.fn(async () => outcome),
    close: vi.fn(async () => {}),
    ...(readForegroundOwner ? { readForegroundOwner: vi.fn(readForegroundOwner) } : {}),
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
      targets: targetsResolvedBy(vi.fn(async () => resolvedTarget)),
      // A warm runner that saw every surface host in the background.
      systemSurfaceForeground: async () => ({ foreground: 'background' }),
    },
  );
  return { route, source };
}

const refusedFor = (proofFailure: string) => ({
  details: expect.objectContaining({ proofFailure }),
});

test('the owner capture reads the named app and checks the surface hosts around the read', async () => {
  const { route, source } = routeWith(fullScreenOwner);

  const result = await route.captureForegroundOwner(ios, attachInput, signal());

  expect(result.foregroundOwnerApp).toEqual({ bundleId: 'com.example.app' });
  expect(appsForPid).toHaveBeenLastCalledWith(ios, 42);
  // The runner reported every host in the background, yet a proof-required read still asks the
  // bridge to refuse when a host appears around it.
  expect(source.acquire).toHaveBeenCalledWith(
    expect.objectContaining({
      target,
      surfaceHostExecutables: IOS_SYSTEM_SURFACE_HOSTS.map((host) => host.processExecutable),
      // The tree read itself must measure a full-screen window for that pid, before and after.
      requireFullScreenWindow: true,
    }),
  );
});

test('a relaunch between the owner read and the tree read refuses without reading', async () => {
  const { route, source } = routeWith(fullScreenOwner, bridgeAcquisition(), {
    ...target,
    pid: 84,
    generation: '84:launch-b',
  });

  await expect(route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
    refusedFor('bridge-fallback'),
  );
  expect(source.acquire).not.toHaveBeenCalled();
});

test('a window the tree read cannot measure as full screen refuses', async () => {
  const { route } = routeWith(fullScreenOwner, {
    stage: 'failed',
    failure: { kind: 'unsupported', code: 'app-window-geometry-unproven' },
  });

  await expect(route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
    refusedFor('bridge-fallback'),
  );
});

test('the owner capture needs measured full-screen geometry', async () => {
  for (const windowGeometry of ['windowed', 'unknown'] as const) {
    const { route, source } = routeWith(async () => ({ pid: 42, windowGeometry }));
    await expect(route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
      refusedFor(`app-window-${windowGeometry}`),
    );
    expect(source.acquire).not.toHaveBeenCalled();
  }
});

test('the owner capture refuses unless exactly one installed app runs as the owner pid', async () => {
  for (const [apps, proofFailure] of [
    [[], 'foreground-owner-not-an-app'],
    [['com.example.app', 'com.example.other'], 'foreground-owner-ambiguous'],
  ] as const) {
    appsForPid.mockResolvedValueOnce([...apps]);
    const { route, source } = routeWith(fullScreenOwner);
    await expect(route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
      refusedFor(proofFailure),
    );
    expect(source.acquire).not.toHaveBeenCalled();
  }

  appsForPid.mockRejectedValueOnce(new Error('launchctl timed out'));
  const probeFailed = routeWith(fullScreenOwner);
  await expect(
    probeFailed.route.captureForegroundOwner(ios, attachInput, signal()),
  ).rejects.toMatchObject(refusedFor('foreground-owner-app-probe-failed'));
});

test('a bridge refusal during the read refuses instead of falling back', async () => {
  const { route } = routeWith(fullScreenOwner, {
    stage: 'failed',
    failure: { kind: 'unsupported', code: 'foreground-owner-changed' },
  });

  await expect(route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
    refusedFor('bridge-fallback'),
  );
});

test('an empty owner answer from a fresh bridge is retried, and other failures are not', async () => {
  const registering = routeWith(
    vi
      .fn<NonNullable<SimulatorSnapshotSource['readForegroundOwner']>>()
      .mockRejectedValueOnce(new SnapshotSourceError('unsupported', 'foreground-owner-unavailable'))
      .mockResolvedValue({ pid: 42, windowGeometry: 'fullScreen' }),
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
  ).rejects.toMatchObject(refusedFor('bridge-connection-closed'));
  expect(failing.source.readForegroundOwner).toHaveBeenCalledTimes(1);
});

test('a route source without an owner reader refuses the owner capture', async () => {
  const { route, source } = routeWith(undefined);

  await expect(route.captureForegroundOwner(ios, attachInput, signal())).rejects.toMatchObject(
    refusedFor('no-simulator-bridge'),
  );
  expect(source.acquire).not.toHaveBeenCalled();
});

test('named contacts verify the owner PID without listing all installed apps', async () => {
  appsForPid.mockClear();
  const { route, source } = routeWith(fullScreenOwner);
  const options = { appBundleId: 'com.example.app' };
  const result = await route.captureForegroundOwner(ios, { options }, signal());
  expect(result.foregroundOwnerApp?.bundleId).toBe(options.appBundleId);
  expect(appsForPid).not.toHaveBeenCalled();
  expect(source.acquire).toHaveBeenCalledWith(
    expect.objectContaining({
      target,
      requireFullScreenWindow: true,
      surfaceHostExecutables: IOS_SYSTEM_SURFACE_HOSTS.map((host) => host.processExecutable),
    }),
  );
});

test('named contacts reject a different app before reading its tree', async () => {
  const { route, source } = routeWith(fullScreenOwner, bridgeAcquisition(), { ...target, pid: 84 });
  await expect(
    route.captureForegroundOwner(ios, { options: { appBundleId: 'com.example.app' } }, signal()),
  ).rejects.toMatchObject(refusedFor('bridge-fallback'));
  expect(source.acquire).not.toHaveBeenCalled();
});

const namedPress = {
  forPress: true,
  options: { appBundleId: 'com.example.app', interactiveOnly: true },
} as const;
test('a named press proves ownership during acquisition without a discovery read', async () => {
  const { source, route } = routeWith(fullScreenOwner);
  await route.captureForegroundOwner(ios, namedPress, signal());
  expect(source.readForegroundOwner).not.toHaveBeenCalled();
  expect(source.acquire).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      target,
      requireFullScreenWindow: true,
      surfaceHostExecutables: IOS_SYSTEM_SURFACE_HOSTS.map((host) => host.processExecutable),
    }),
  );
  await route.captureForegroundOwner(ios, attachInput, signal());
  expect(source.readForegroundOwner).toHaveBeenCalledTimes(1);
});
test('a named press refuses if acquisition cannot prove full-screen ownership', async () => {
  const { route } = routeWith(fullScreenOwner, {
    stage: 'failed',
    failure: { kind: 'unsupported', code: 'app-window-geometry-unproven' },
  });
  await expect(route.captureForegroundOwner(ios, namedPress, signal())).rejects.toMatchObject(
    refusedFor('bridge-fallback'),
  );
});

test('a named press cannot replace a pinned process with a relaunched app', async () => {
  const { route, source } = routeWith(fullScreenOwner);
  const options = { ...namedPress.options, foregroundOwnerProof: { pid: 84 } };
  await expect(
    route.captureForegroundOwner(ios, { ...namedPress, options }, signal()),
  ).rejects.toMatchObject(refusedFor('foreground-owner-changed'));
  expect(source.acquire).not.toHaveBeenCalled();
});
