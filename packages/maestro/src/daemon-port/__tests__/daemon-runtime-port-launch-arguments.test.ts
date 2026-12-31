import { describe, expect, test, vi } from 'vitest';
import type { MaestroRuntimeCommand } from '@agent-device/maestro';
import type { CommandFlags } from '@agent-device/contracts/command';
import type { DaemonResponse } from '@agent-device/kernel/contracts';
import {
  PLATFORM_RUNTIME_REASONS,
  unavailableFact,
  type RuntimeOperationUnavailability,
} from '@agent-device/contracts/platform-runtime';
import type { MaestroDaemonOperationRequest } from '../daemon-runtime-public-operation.ts';
import { createDaemonMaestroRuntimePort } from '../daemon-runtime-port.ts';
import { makeDependencies, makeRuntimeEnvelope } from './daemon-runtime-port-fixtures.ts';

type LaunchAppCommand = Extract<MaestroRuntimeCommand, { kind: 'launchApp' }>;

type LaunchProbeInput = Readonly<{ target: string | undefined; flags: CommandFlags | undefined }>;

/** The refusal an owner's `openApplication` launch-arguments subject reports (#5733 item 3). */
const LAUNCH_ARGUMENTS_REFUSAL: RuntimeOperationUnavailability = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl launches an app without arguments; open a deep link instead.',
);

function makePort(
  requests: MaestroDaemonOperationRequest[],
  platform: 'ios' | 'android',
  options: {
    readLaunchArgumentRefusal?: (
      launch: LaunchProbeInput,
    ) => Promise<RuntimeOperationUnavailability | undefined>;
    /** Records the capability read and each dispatched command on one ordered timeline. */
    timeline?: string[];
  } = {},
) {
  const { timeline, ...portOptions } = options;
  return createDaemonMaestroRuntimePort({
    ...makeRuntimeEnvelope({ flags: { platform, replayBackend: 'maestro' } }),
    invoke: async (request) => {
      requests.push(request);
      timeline?.push(request.command);
      return { ok: true, data: {} } satisfies DaemonResponse;
    },
    dependencies: makeDependencies(),
    platform,
    ...portOptions,
  });
}

function launchAppCommand(
  overrides: Partial<Pick<LaunchAppCommand, 'arguments' | 'launchArguments' | 'permissions'>> = {},
): LaunchAppCommand {
  return {
    kind: 'launchApp',
    source: { line: 2 },
    appId: 'com.example.app',
    clearState: true,
    ...overrides,
  };
}

function launchArguments(spelling: 'arguments' | 'launchArguments') {
  const values = { kind: 'list' as const, values: ['--seed', '7'] };
  return spelling === 'arguments' ? { arguments: values } : { launchArguments: values };
}

describe.each([
  { spelling: 'arguments', permissions: true },
  { spelling: 'launchArguments', permissions: true },
  { spelling: 'arguments', permissions: false },
  { spelling: 'launchArguments', permissions: false },
] as const)(
  'a refused launch-argument capability leaves the $spelling launchApp with zero requests ($permissions)',
  ({ spelling, permissions }) => {
    test('the refusal precedes every mutation', async () => {
      const requests: MaestroDaemonOperationRequest[] = [];
      const reads: LaunchProbeInput[] = [];
      const readLaunchArgumentRefusal = vi.fn(async (launch: LaunchProbeInput) => {
        reads.push(launch);
        return LAUNCH_ARGUMENTS_REFUSAL;
      });
      const port = makePort(requests, 'android', { readLaunchArgumentRefusal });

      await expect(
        port.execute({
          command: launchAppCommand({
            ...(permissions ? { permissions: { camera: 'allow' } } : {}),
            ...launchArguments(spelling),
          }),
          appId: 'com.example.app',
          generation: 0,
          env: {},
          targetTimeoutMs: 17_000,
          invalidateObservation() {},
        }),
      ).rejects.toMatchObject({
        code: 'UNSUPPORTED_OPERATION',
        message: 'The requested launch is not supported on this device.',
        details: {
          reason: 'unsupported-provider-mode',
          hint: 'Revyl launches an app without arguments; open a deep link instead.',
        },
      });

      // The capability read is the only act: no clear-app-state, no permission, no open.
      expect(requests).toEqual([]);
      // The read names the launch: its target and the flags the open would carry.
      expect(reads).toEqual([
        { target: 'com.example.app', flags: expect.objectContaining({ platform: 'android' }) },
      ]);
      expect(readLaunchArgumentRefusal).toHaveBeenCalledTimes(1);
    });
  },
);

test('an accepted capability keeps the full sequence: clear, permissions, launch', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const timeline: string[] = [];
  const port = makePort(requests, 'android', {
    timeline,
    readLaunchArgumentRefusal: async () => {
      timeline.push('capability');
      return undefined;
    },
  });

  await port.execute({
    command: launchAppCommand({
      permissions: { camera: 'allow' },
      ...launchArguments('launchArguments'),
    }),
    appId: 'com.example.app',
    generation: 0,
    env: {},
    targetTimeoutMs: 17_000,
    invalidateObservation() {},
  });

  // One ordered timeline: the capability read precedes every dispatched command.
  expect(timeline).toEqual(['capability', 'settings', 'settings', 'open']);
  expect(requests[0]?.positionals).toEqual(['clear-app-state', 'com.example.app']);
  expect(requests[1]?.positionals).toEqual(['permission', 'grant', 'camera']);
  expect(requests[2]).toMatchObject({
    command: 'open',
    positionals: ['com.example.app'],
    flags: { launchArgs: ['--seed', '7'] },
  });
  expect(requests[2]?.flags).not.toMatchObject({ clearAppState: true });
});

test('a launch without arguments never reads the capability', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const readLaunchArgumentRefusal = vi.fn(async () => LAUNCH_ARGUMENTS_REFUSAL);
  const port = makePort(requests, 'android', { readLaunchArgumentRefusal });

  await port.execute({
    command: launchAppCommand({ permissions: { camera: 'allow' } }),
    appId: 'com.example.app',
    generation: 0,
    env: {},
    targetTimeoutMs: 17_000,
    invalidateObservation() {},
  });

  expect(requests.map(({ command }) => command)).toEqual(['settings', 'settings', 'open']);
  expect(readLaunchArgumentRefusal).not.toHaveBeenCalled();
});

test('arguments without a capability read keep the historical single open', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const port = makePort(requests, 'android');

  await port.execute({
    command: launchAppCommand({ ...launchArguments('arguments') }),
    appId: 'com.example.app',
    generation: 0,
    env: {},
    targetTimeoutMs: 17_000,
    invalidateObservation() {},
  });

  expect(requests).toEqual([
    expect.objectContaining({
      command: 'open',
      positionals: ['com.example.app'],
      flags: expect.objectContaining({
        clearAppState: true,
        launchArgs: ['--seed', '7'],
      }),
    }),
  ]);
});

test('a refused permission map launches nothing even with launch arguments', async () => {
  const requests: MaestroDaemonOperationRequest[] = [];
  const readLaunchArgumentRefusal = vi.fn(async () => LAUNCH_ARGUMENTS_REFUSAL);
  const port = makePort(requests, 'android', { readLaunchArgumentRefusal });

  await expect(
    port.execute({
      command: launchAppCommand({
        permissions: { health: 'allow' },
        ...launchArguments('launchArguments'),
      }),
      appId: 'com.example.app',
      generation: 0,
      env: {},
      targetTimeoutMs: 17_000,
      invalidateObservation() {},
    }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: /health.*not supported/i,
    details: { hint: expect.stringContaining('Supported: all, camera') },
  });

  // The map is validated before any request, as it is without arguments.
  expect(requests).toEqual([]);
  expect(readLaunchArgumentRefusal).not.toHaveBeenCalled();
});
