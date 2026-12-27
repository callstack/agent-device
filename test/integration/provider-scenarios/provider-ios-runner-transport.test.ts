import type { DaemonWireRequest } from '@agent-device/contracts/command';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createProviderDeviceRuntimeRequestProviders } from '../../../src/provider-device-runtime.ts';
import type {
  DeviceInventoryProvider,
  DeviceLease,
  LeaseLifecycleProvider,
  ProviderDeviceRuntime,
} from '@agent-device/contracts/device';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { applePlugin } from '@agent-device/platform-apple';
import type {
  AppleRunnerCommandOptions,
  AppleRunnerProvider,
  RunnerCommand,
} from '@agent-device/apple-runner';
import { withAppleRunnerProvider } from '@agent-device/apple-runner';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { assertRpcError, assertRpcOk } from './assertions.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';
import { createProviderScenarioLifecycleModule } from './provider-device-runtime.fixtures.ts';

const PROVIDER = 'fake-ios-runner-provider';
const DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'fake-ios-runner-provider:simulator-1',
  name: 'Fake Runner Transport iOS Simulator',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
  osVersion: '27.0',
};

type RecordedRunnerCall = { command: RunnerCommand; options: AppleRunnerCommandOptions };
type RunnerTransportCalls = { runner: RecordedRunnerCall[]; opens: number };

// Issue #1297 acceptance path: a provider that only supplies an
// AppleRunnerProvider transport (plus its own `open`) reuses the SHARED Apple
// interactor — selector resolution, tap, fill, and snapshot all arrive at the
// provider transport as runner-protocol commands instead of local XCTest.
// This world has NO request-boundary resolver, so the fixture's method scope is
// the only thing keeping runner traffic off the local runtime.
test('provider-supplied Apple runner transport reuses the shared interactor stack', async () => {
  await withProviderScenarioResource(createInteractorSeamWorld, async ({ daemon, calls }) => {
    const lease = await allocateLease(daemon);
    const request = { flags: leaseFlags(lease.leaseId), meta: leaseMeta(lease.leaseId) };

    assertRpcOk(await daemon.callCommand('open', ['com.example.app'], request.flags, request));
    assert.equal(calls.opens, 1);

    assert.match(
      String(
        assertRpcOk(
          await daemon.callCommand(
            'get',
            ['text', 'label="Provider Ready"'],
            request.flags,
            request,
          ),
        ).text,
      ),
      /^Provider Ready$/,
    );
    assert.equal(
      assertRpcOk(
        await daemon.callCommand(
          'is',
          ['exists', 'label="Provider Ready"'],
          request.flags,
          request,
        ),
      ).pass,
      true,
    );
    assertRpcOk(
      await daemon.callCommand('wait', ['label="Provider Ready"'], request.flags, request),
    );

    assertRpcOk(
      await daemon.callCommand('click', ['label="Provider Ready"'], request.flags, request),
    );
    const tap = calls.runner.find((call) => call.command.command === 'tap');
    assert.ok(tap, 'expected a runner-protocol tap on the provider transport');
    // The shared runtime resolved the selector against the transport's snapshot
    // and tapped the element center, whichever tap vehicle it picked.
    assert.deepEqual({ x: tap.command.x, y: tap.command.y }, { x: 60, y: 30 });

    assertRpcOk(
      await daemon.callCommand('fill', ['label="Provider Input"', 'hello'], request.flags, request),
    );
    const fill = calls.runner.find(
      (call) => call.command.command === 'type' && call.command.textEntryMode === 'replace',
    );
    assert.ok(fill, 'expected a runner-protocol fill on the provider transport');
    assert.equal(fill.command.text, 'hello');
    assert.deepEqual({ x: fill.command.x, y: fill.command.y }, { x: 60, y: 90 });

    const snapshots = calls.runner.filter((call) => call.command.command === 'snapshot');
    assert.ok(
      snapshots.length >= 4,
      `expected shared snapshot runtime traffic on the transport, got ${snapshots.length}`,
    );
  });
});

// The Action Button press is an interactor operation on the same seam as a tap, and it owes the
// session app nothing: the press must reach the provider transport and must not spend an activation
// on the way (#2699). This world has no request-boundary resolver, so a press that leaked to the
// local XCTest runtime would never be recorded here.
test('provider transport carries the Action Button press without an app activation', async () => {
  await withProviderScenarioResource(createInteractorSeamWorld, async ({ daemon, calls }) => {
    const lease = await allocateLease(daemon);
    const request = { flags: leaseFlags(lease.leaseId), meta: leaseMeta(lease.leaseId) };
    assertRpcOk(await daemon.callCommand('open', ['com.example.app'], request.flags, request));

    calls.runner.length = 0;
    assert.deepEqual(
      assertRpcOk(await daemon.callCommand('action-button', [], request.flags, request)),
      { action: 'action-button', message: 'Pressed Action Button' },
    );
    assert.ok(
      calls.runner.some((call) => call.command.command === 'actionButton'),
      'expected actionButton on the provider transport, not local XCTest',
    );
    assert.deepEqual(
      calls.runner.filter((call) => call.command.command === 'activate'),
      [],
      'an Action Button press must not activate the session app',
    );
  });
});

// The volume press rides the same interactor seam and owes the session app the same nothing:
// `hardware-button volume-up` must reach the provider transport as the `volumeUp` runner command
// without activating the app (#3848).
test('provider transport carries the hardware-button volume press without an app activation', async () => {
  await withProviderScenarioResource(
    createPhysicalInteractorSeamWorld,
    async ({ daemon, calls }) => {
      const lease = await allocateLease(daemon);
      const request = { flags: leaseFlags(lease.leaseId), meta: leaseMeta(lease.leaseId) };
      assertRpcOk(await daemon.callCommand('open', ['com.example.app'], request.flags, request));

      calls.runner.length = 0;
      assert.deepEqual(
        assertRpcOk(
          await daemon.callCommand('hardware-button', ['volume-up'], request.flags, request),
        ),
        {
          action: 'hardware-button',
          button: 'volume-up',
          message: 'Pressed hardware button volume-up',
        },
      );
      assert.ok(
        calls.runner.some((call) => call.command.command === 'volumeUp'),
        'expected volumeUp on the provider transport, not local XCTest',
      );
      assert.deepEqual(
        calls.runner.filter((call) => call.command.command === 'activate'),
        [],
        'a hardware-button press must not activate the session app',
      );
    },
  );
});

// Apple exposes no power press to XCUITest on any kind, so even the physical-device world refuses
// `hardware-button power` at admission, before anything reaches the transport (#3848).
test('provider transport refuses hardware-button power before any runner traffic', async () => {
  await withProviderScenarioResource(
    createPhysicalInteractorSeamWorld,
    async ({ daemon, calls }) => {
      const lease = await allocateLease(daemon);
      const request = { flags: leaseFlags(lease.leaseId), meta: leaseMeta(lease.leaseId) };
      assertRpcOk(await daemon.callCommand('open', ['com.example.app'], request.flags, request));

      calls.runner.length = 0;
      assertRpcError(
        await daemon.callCommand('hardware-button', ['power'], request.flags, request),
        500,
        'UNSUPPORTED_OPERATION',
        /hardware-button/,
      );
      assert.deepEqual(calls.runner, [], 'a refused power press must not reach the transport');
    },
  );
});

// A hinge pose is sent by a HID helper the host spawns inside a local iOS simulator, which a
// provider-owned device is not, so the provider fixture states the refusal cell and admission
// refuses before anything reaches the transport.
test('provider transport refuses a fold before any runner traffic', async () => {
  await withProviderScenarioResource(createInteractorSeamWorld, async ({ daemon, calls }) => {
    const lease = await allocateLease(daemon);
    const request = { flags: leaseFlags(lease.leaseId), meta: leaseMeta(lease.leaseId) };
    assertRpcOk(await daemon.callCommand('open', ['com.example.app'], request.flags, request));

    calls.runner.length = 0;
    assertRpcError(
      await daemon.callCommand('fold', ['open'], request.flags, request),
      500,
      'UNSUPPORTED_OPERATION',
      /fold/,
    );
    assert.deepEqual(calls.runner, [], 'a refused fold must not reach the provider transport');
  });
});

// Daemon routes that issue runner commands OUTSIDE interactor methods (keyboard,
// native alert, point read, iOS sequences) must reach the provider transport via
// the request-boundary `appleRunnerProvider` scope instead of escaping to the
// local XCTest runtime — and that scope must preserve the request's id, since
// scoped-provider resolution requires the scope and call requestIds to match.
test('daemon direct runner routes reach the provider transport through the request scope', async () => {
  await withProviderScenarioResource(createRequestScopeWorld, async ({ daemon, calls }) => {
    const lease = await allocateLease(daemon);
    const flags = leaseFlags(lease.leaseId);
    assertRpcOk(
      await daemon.callCommand('open', ['com.example.app'], flags, {
        meta: leaseMeta(lease.leaseId),
      }),
    );

    calls.runner.length = 0;
    const press = assertRpcOk(
      await daemon.callCommand(
        'keyboard',
        ['press', 'z'],
        { ...flags, modifiers: 'command,shift' },
        {
          meta: leaseMeta(lease.leaseId),
        },
      ),
    );
    assert.deepEqual(press.modifiers, ['command', 'shift']);
    const shortcut = calls.runner.find((call) => call.command.command === 'keyboardPress');
    assert.equal(shortcut?.command.appBundleId, 'com.example.app');
    assert.deepEqual(shortcut?.command.keyboardPress, {
      key: 'z',
      modifiers: ['command', 'shift'],
    });

    const keyboardMeta = { ...leaseMeta(lease.leaseId), requestId: 'req-keyboard-1' };
    assertRpcOk(await daemon.callCommand('keyboard', ['dismiss'], flags, { meta: keyboardMeta }));
    const dismiss = calls.runner.find((call) => call.command.command === 'keyboardDismiss');
    assert.ok(dismiss, 'expected keyboardDismiss on the provider transport, not local XCTest');
    assert.equal(
      dismiss.options.requestId,
      'req-keyboard-1',
      'direct-route runner call lost the per-request id across the request-boundary scope',
    );
  });
});

test.each([
  ['interactor', createInteractorSeamWorld],
  ['request scope', createRequestScopeWorld],
] as const)(
  'provider %s reads VoiceOver in the same app session as keyboard navigation',
  async (_seam, world) => {
    await withProviderScenarioResource(world, async ({ daemon, calls }) => {
      const lease = await allocateLease(daemon);
      const flags = leaseFlags(lease.leaseId);
      assertRpcOk(
        await daemon.callCommand('open', ['com.example.app'], flags, {
          meta: leaseMeta(lease.leaseId),
        }),
      );

      calls.runner.length = 0;
      for (const key of ['right', 'left']) {
        assertRpcOk(
          await daemon.callCommand(
            'keyboard',
            ['press', key],
            { ...flags, modifiers: 'control,option' },
            { meta: leaseMeta(lease.leaseId) },
          ),
        );
        const meta = { ...leaseMeta(lease.leaseId), requestId: `req-voiceover-${key}` };
        const data = assertRpcOk(await daemon.callCommand('voiceover', [], flags, { meta }));
        assert.deepEqual(data, { enabled: true, speech: 'Provider Ready' });
      }
      assert.deepEqual(
        calls.runner.map(({ command }) => command.command),
        ['keyboardPress', 'voiceover', 'keyboardPress', 'voiceover'],
      );
      for (const [index, key] of ['right', 'left'].entries()) {
        const press = calls.runner[index * 2]!;
        const read = calls.runner[index * 2 + 1]!;
        assert.deepEqual(press.command.keyboardPress, { key, modifiers: ['control', 'option'] });
        assert.equal(press.command.appBundleId, 'com.example.app');
        assert.equal(read.command.appBundleId, 'com.example.app');
        assert.equal(read.options.requestId, `req-voiceover-${key}`);
      }
    });
  },
);

// Per-request RunnerContext threading: the daemon builds the interactor per
// request, so runner calls carry the request's id (cancellation/accounting)
// instead of the construction-time context. Runs without the request-boundary
// resolver so the id can only arrive via getInteractor's runnerContext.
test('provider transport runner calls carry the per-request id', async () => {
  await withProviderScenarioResource(createInteractorSeamWorld, async ({ daemon, calls }) => {
    const lease = await allocateLease(daemon);
    const flags = leaseFlags(lease.leaseId);
    const openMeta = { ...leaseMeta(lease.leaseId), requestId: 'req-open-1' };
    assertRpcOk(await daemon.callCommand('open', ['com.example.app'], flags, { meta: openMeta }));

    calls.runner.length = 0;
    const clickMeta = { ...leaseMeta(lease.leaseId), requestId: 'req-click-1' };
    assertRpcOk(
      await daemon.callCommand('click', ['label="Provider Ready"'], flags, { meta: clickMeta }),
    );
    assert.ok(calls.runner.length >= 1, 'expected runner traffic for the click request');
    for (const call of calls.runner) {
      assert.equal(
        call.options.requestId,
        'req-click-1',
        `runner ${call.command.command} lost the per-request id`,
      );
    }
  });
});

async function allocateLease(
  daemon: Awaited<ReturnType<typeof createProviderScenarioHarness>>,
): Promise<DeviceLease> {
  const response = await daemon.callCommand('lease_allocate', [], leaseFlags(), {
    meta: leaseMeta(),
  });
  return assertRpcOk<{ lease: DeviceLease }>(response).lease;
}

// The interactor seam alone: no getAppleRunnerProvider, so nothing scopes the
// request — only the transport injected into createAppleInteractor routes.
async function createInteractorSeamWorld() {
  return await createRunnerTransportWorld({ requestScope: false });
}

// The same seam with a physical iPhone leaf: the hardware-button volume fact admits a physical
// device, so the press must reach the transport on this world (#3848).
async function createPhysicalInteractorSeamWorld() {
  return await createRunnerTransportWorld({
    requestScope: false,
    device: { ...DEVICE, kind: 'device' },
  });
}

// The request-boundary seam: getAppleRunnerProvider scopes the whole request,
// covering runner commands issued outside interactor methods.
async function createRequestScopeWorld() {
  return await createRunnerTransportWorld({ requestScope: true });
}

async function createRunnerTransportWorld(options: { requestScope: boolean; device?: DeviceInfo }) {
  const calls: RunnerTransportCalls = { runner: [], opens: 0 };
  const runtime = createProviderRuntime(calls, options);
  const providers = createProviderDeviceRuntimeRequestProviders([runtime]);
  const providerModule = createProviderScenarioLifecycleModule(
    runtime,
    providerRuntimeOwner(PROVIDER, 'ios-runner-transport'),
  );
  const daemon = await createProviderScenarioHarness({
    ...providers,
    deviceInventorySource: providers.deviceInventorySource!,
    platformRuntime: {
      providerRuntimes: [runtime],
      providerModules: [{ runtime, module: providerModule }],
    },
  });
  return {
    daemon,
    calls,
    close: async () => {
      await runtime.shutdown();
      await daemon.close();
    },
  };
}

function createProviderRuntime(
  calls: RunnerTransportCalls,
  options: { requestScope: boolean; device?: DeviceInfo },
): ProviderDeviceRuntime {
  const device = options.device ?? DEVICE;
  const transport: AppleRunnerProvider = {
    hasLiveSession: () => true,
    runCommand: async (_device, command, options) => {
      calls.runner.push({ command, options });
      return runnerResultFor(command);
    },
  };
  const leaseLifecycle: LeaseLifecycleProvider = {
    allocate: async (lease) =>
      lease.leaseProvider === PROVIDER ? { provider: PROVIDER, deviceId: device.id } : undefined,
  };
  const deviceInventoryProvider: DeviceInventoryProvider = async (request) =>
    request.leaseProvider === PROVIDER && request.leaseId ? [device] : null;
  return {
    provider: PROVIDER,
    leaseLifecycle,
    deviceInventoryProvider,
    ownsDevice: (candidate) => candidate.id === device.id,
    getInteractor: (candidate, runnerContext) =>
      candidate.id === device.id
        ? createRunnerTransportInteractor(calls, transport, runnerContext, device)
        : undefined,
    ...(options.requestScope
      ? {
          getAppleRunnerProvider: (candidate: DeviceInfo) =>
            candidate.id === device.id ? transport : undefined,
        }
      : {}),
    shutdown: async () => undefined,
  };
}

function createRunnerTransportInteractor(
  calls: RunnerTransportCalls,
  transport: AppleRunnerProvider,
  runnerContext: RunnerContext | undefined,
  device: DeviceInfo,
): Interactor {
  const runner = runnerContext ?? {};
  const implementation = applePlugin.createInteractor(device, runner, {
    env: process.env,
    cwd: process.cwd(),
  });
  return new Proxy({} as Interactor, {
    get(_target, property) {
      if (property === 'then') return undefined;
      if (property === 'open') {
        return async () => {
          calls.opens += 1;
        };
      }
      return (...args: unknown[]) =>
        withAppleRunnerProvider(
          transport,
          { deviceId: device.id, requestId: runner.requestId },
          async () => {
            const interactor = await implementation;
            const operation = interactor[property as keyof Interactor];
            if (typeof operation !== 'function') {
              throw new TypeError(`Apple interactor method '${String(property)}' is unavailable`);
            }
            return Reflect.apply(operation, interactor, args);
          },
        );
    },
  });
}

function runnerResultFor(command: RunnerCommand): Record<string, unknown> {
  switch (command.command) {
    case 'snapshot':
      return {
        nodes: [
          {
            index: 0,
            type: 'Application',
            label: 'Example',
            rect: { x: 0, y: 0, width: 400, height: 800 },
          },
          {
            index: 1,
            parentIndex: 0,
            type: 'Button',
            label: 'Provider Ready',
            hittable: true,
            rect: { x: 20, y: 10, width: 80, height: 40 },
          },
          {
            index: 2,
            parentIndex: 0,
            type: 'TextField',
            label: 'Provider Input',
            hittable: true,
            rect: { x: 20, y: 70, width: 80, height: 40 },
          },
        ],
      };
    case 'voiceover':
      return { enabled: true, speech: 'Provider Ready' };
    case 'tap':
      return { x: command.x, y: command.y };
    default:
      return {};
  }
}

function leaseFlags(leaseId?: string): DaemonWireRequest['flags'] {
  return {
    platform: 'ios',
    tenant: 'team-a',
    runId: 'run-a',
    leaseId,
    leaseProvider: PROVIDER,
  };
}

function leaseMeta(leaseId?: string): DaemonWireRequest['meta'] {
  return {
    tenantId: 'team-a',
    runId: 'run-a',
    leaseId,
    leaseBackend: 'ios-instance',
    leaseProvider: PROVIDER,
    deviceKey: DEVICE.id,
    clientId: 'client-a',
  };
}
