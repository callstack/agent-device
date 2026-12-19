import assert from 'node:assert/strict';
import { beforeEach, test, vi } from 'vitest';
import { OPEN_LAUNCH_ARGUMENTS_SUBJECT } from '@agent-device/contracts/application-lifecycle-runtime';
import {
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
  type RuntimeFacts,
  type RuntimeOperationFact,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonRequest } from '../../core/daemon-request.ts';

// The device the request resolution answers for, so the probe's lazy resolution is deterministic.
vi.mock('@agent-device/device-selection/dispatch-resolve', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    resolveTargetDevice: vi.fn(async () => RESOLVED_DEVICE),
  };
});

import { resolveTargetDevice } from '@agent-device/device-selection/dispatch-resolve';
import { createLaunchArgumentRefusalProbe } from '../replay-launch-argument-capability.ts';

const SESSION_DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'revyl:ios:lease-1',
  name: 'Revyl ios run-1',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

const RESOLVED_DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'sim-1',
  name: 'iPhone 17 Pro',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

const REQ = {
  token: 't',
  session: 's',
  command: 'replay',
  flags: { platform: 'ios' },
} as unknown as DaemonRequest;

// A selector the request flags do not carry: the resolution must show it came from the launch.
const LAUNCH_SELECTOR = 'named-launch-device';

beforeEach(() => {
  vi.mocked(resolveTargetDevice).mockClear();
});

function factsWith(openApplication: RuntimeOperationFact): RuntimeFacts<PlatformRuntimeOperations> {
  return {
    device: { family: 'apple', kind: 'simulator', providerMode: 'provider-runtime' },
    operations: { openApplication } as RuntimeFacts<PlatformRuntimeOperations>['operations'],
  };
}

const subjectRefusal = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl launches an app without arguments; open a deep link instead.',
);

test('the probe reads only the openApplication fact, for its launch-arguments subject', async () => {
  const inspected: Array<{ device: DeviceInfo; requested: readonly string[] | undefined }> = [];
  const probe = createLaunchArgumentRefusalProbe({
    inspectFacts: async (device, requested) => {
      inspected.push({ device, requested });
      return factsWith({ available: true });
    },
    req: REQ,
    env: {},
    sessionDevice: () => SESSION_DEVICE,
  });

  const refusal = await probe({ target: 'com.example.app', flags: { platform: 'ios' } });

  assert.equal(refusal, undefined);
  assert.deepEqual(inspected, [{ device: SESSION_DEVICE, requested: ['openApplication'] }]);
  // The session's device names it; the request resolution never runs.
  assert.equal(vi.mocked(resolveTargetDevice).mock.calls.length, 0);
});

test('without a session the probe resolves the device the launch itself would reach', async () => {
  const inspected: DeviceInfo[] = [];
  const probe = createLaunchArgumentRefusalProbe({
    inspectFacts: async (device) => {
      inspected.push(device);
      return factsWith({
        available: true,
        subjects: { [OPEN_LAUNCH_ARGUMENTS_SUBJECT]: subjectRefusal },
      });
    },
    req: REQ,
    env: {},
    sessionDevice: () => undefined,
  });

  // The launch's own flags carry a selector the request flags do not: the resolution runs on
  // the launch's flags, not the request's.
  const refusal = await probe({
    target: 'com.example.app',
    flags: { platform: 'ios', device: LAUNCH_SELECTOR },
  });

  assert.deepEqual(refusal, subjectRefusal);
  assert.deepEqual(inspected, [RESOLVED_DEVICE]);
  const flags = vi.mocked(resolveTargetDevice).mock.calls.at(-1)?.[0] as
    | { platform?: string; device?: string }
    | undefined;
  assert.equal(flags?.platform, 'ios');
  assert.equal(flags?.device, LAUNCH_SELECTOR);
});

test('the resolution mirrors the dispatch: request-only flags do not reach it', async () => {
  // The launch envelope drops the request's lease flag, so the nested dispatch resolves without
  // it; the probe must meet the same resolution, not the request's raw flags.
  const probe = createLaunchArgumentRefusalProbe({
    inspectFacts: async () => factsWith({ available: true }),
    req: {
      ...REQ,
      flags: { platform: 'ios', leaseProvider: 'revyl' },
    } as unknown as DaemonRequest,
    env: {},
    sessionDevice: () => undefined,
  });

  await probe({ target: 'com.example.app', flags: { platform: 'ios' } });

  const flags = vi.mocked(resolveTargetDevice).mock.calls.at(-1)?.[0] as
    | { leaseProvider?: string }
    | undefined;
  assert.equal(flags?.leaseProvider, undefined);
});

test('an owner without the subject answers from its base fact, and a refused base refuses', async () => {
  const serving = createLaunchArgumentRefusalProbe({
    inspectFacts: async () => factsWith({ available: true }),
    req: REQ,
    env: {},
    sessionDevice: () => SESSION_DEVICE,
  });
  assert.equal(await serving({ target: undefined, flags: undefined }), undefined);

  const gone = unavailableFact(PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason);
  const ended = createLaunchArgumentRefusalProbe({
    inspectFacts: async () => factsWith(gone),
    req: REQ,
    env: {},
    sessionDevice: () => SESSION_DEVICE,
  });
  assert.deepEqual(await ended({ target: undefined, flags: undefined }), gone);
});
