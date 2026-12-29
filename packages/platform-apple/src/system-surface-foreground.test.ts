import { beforeEach, expect, test, vi } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { IOS_SYSTEM_SURFACE_HOSTS } from '@agent-device/contracts/ios-system-surface';

const runner = vi.hoisted(() => ({
  readRunnerSessionLiveness: vi.fn(),
  runAppleRunnerCommand: vi.fn(),
}));
vi.mock('./core/runner-client.ts', () => runner);

import { createSystemSurfaceForegroundProbe } from './system-surface-foreground.ts';

const ios = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'ios-1',
  name: 'iPhone',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
} as const satisfies DeviceInfo;

const [safari, passbook, storekit] = IOS_SYSTEM_SURFACE_HOSTS.map((host) => host.bundleId);

beforeEach(() => {
  runner.readRunnerSessionLiveness.mockReset();
  runner.runAppleRunnerCommand.mockReset();
  runner.readRunnerSessionLiveness.mockReturnValue({ sessionId: 'runner-1', liveness: 'ready' });
});

function statesByHost(states: Record<string, unknown>) {
  runner.runAppleRunnerCommand.mockImplementation(async (_device, command) => ({
    applicationState: states[command.appBundleId],
  }));
}

function probe() {
  return createSystemSurfaceForegroundProbe()(ios, {
    signal: new AbortController().signal,
    requestId: 'req-1',
  });
}

test('every registered host off screen is background, read only from the ready runner session', async () => {
  statesByHost({
    [safari!]: 'runningBackgroundSuspended',
    [passbook!]: 'notRunning',
    [storekit!]: 'notRunning',
  });

  await expect(probe()).resolves.toEqual({ foreground: 'background', sessionId: 'runner-1' });
  expect(
    runner.runAppleRunnerCommand.mock.calls.map(([, command, options]) => [command, options]),
  ).toEqual(
    [safari, passbook, storekit].map((bundleId) => [
      { command: 'appState', appBundleId: bundleId },
      expect.objectContaining({
        expectedRunnerSessionId: 'runner-1',
        foregroundProbe: true,
        requestId: 'req-1',
      }),
    ]),
  );
});

test('a decisive first host answers without waiting for the hosts after it', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  runner.runAppleRunnerCommand.mockImplementation(async (_device, command) => {
    if (command.appBundleId === safari) return { applicationState: 'runningForeground' };
    await pending;
    return { applicationState: 'notRunning' };
  });

  await expect(probe()).resolves.toEqual({
    foreground: {
      kind: 'foreground',
      host: IOS_SYSTEM_SURFACE_HOSTS.find((host) => host.bundleId === safari),
    },
    sessionId: 'runner-1',
  });
  // Every read still went out together.
  expect(runner.runAppleRunnerCommand).toHaveBeenCalledTimes(IOS_SYSTEM_SURFACE_HOSTS.length);
  release();
});

test('one background host does not hide another one presenting', async () => {
  statesByHost({
    [safari!]: 'runningBackground',
    [passbook!]: 'runningForeground',
    [storekit!]: 'notRunning',
  });

  await expect(probe()).resolves.toEqual({
    foreground: {
      kind: 'foreground',
      host: IOS_SYSTEM_SURFACE_HOSTS.find((host) => host.bundleId === passbook),
    },
    sessionId: 'runner-1',
  });
});

test('a foreground StoreKitUIService host resolves to the in-app-purchase surface', async () => {
  statesByHost({
    [safari!]: 'notRunning',
    [passbook!]: 'notRunning',
    [storekit!]: 'runningForeground',
  });

  await expect(probe()).resolves.toEqual({
    foreground: {
      kind: 'foreground',
      host: IOS_SYSTEM_SURFACE_HOSTS.find((host) => host.bundleId === storekit),
    },
    sessionId: 'runner-1',
  });
});

test.for([
  ['no runner session', null],
  ['a runner still starting', { sessionId: 'runner-1', liveness: 'starting' }],
] as const)('%s is unknown and sends no command', async ([, liveness]) => {
  runner.readRunnerSessionLiveness.mockReturnValue(liveness);

  await expect(probe()).resolves.toEqual({ foreground: 'unknown' });
  expect(runner.runAppleRunnerCommand).not.toHaveBeenCalled();
});

test.for([
  ['an unknown state', 'unknown'],
  ['an undeclared state', 'suspendedSomehow'],
  ['no state', undefined],
] as const)('%s is unknown', async ([, state]) => {
  statesByHost({ [safari!]: state, [passbook!]: 'notRunning', [storekit!]: 'notRunning' });

  await expect(probe()).resolves.toEqual({ foreground: 'unknown', sessionId: 'runner-1' });
});

test('a failed read is unknown, and a cancelled request still cancels', async () => {
  runner.runAppleRunnerCommand.mockRejectedValue(new Error('runner unreachable'));
  await expect(probe()).resolves.toEqual({ foreground: 'unknown', sessionId: 'runner-1' });

  const controller = new AbortController();
  controller.abort(new Error('request cancelled'));
  await expect(
    createSystemSurfaceForegroundProbe()(ios, { signal: controller.signal }),
  ).rejects.toThrow('request cancelled');
});
