import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { expect, test, vi } from 'vitest';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  type DeviceBinding,
  type RuntimeFacts,
  type RuntimeOperationFact,
} from '@agent-device/contracts/platform-runtime';
import {
  clipboardReadUse,
  clipboardWriteUse,
  type PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import { deviceShape, type DeviceInfo } from '@agent-device/kernel/device';
import type {
  BindDeviceRuntime,
  InspectDeviceRuntimeFacts,
} from '../../../core/request-runtime-binding.ts';
import {
  makeSession,
  makeSessionStore,
  mockEnsureDeviceReady,
  mockResolveTargetDevice,
} from '../../../__tests__/support/handlers/session-test-harness.ts';
import { handleSessionClipboardCommand } from '../session-clipboard.ts';

// File-scoped id, not a shared literal: this owner binding's `local-family` kind reaches the real
// on-disk device-claim admission (`require-owner` policy), so a shared id risks a cross-file claim
// collision under parallel test-file execution.
const androidDevice: DeviceInfo = {
  id: 'clipboard-runtime-5554',
  name: 'Pixel',
  platform: 'android',
  kind: 'emulator',
  target: 'mobile',
  booted: true,
};
const available = Object.freeze({ available: true } as const);
const unavailable = Object.freeze({
  available: false,
  reason: 'unsupported-platform-leaf' as const,
  hint: 'clipboard is supported on Apple simulators and the macOS host, not on physical devices of this OS.',
});

function harness(
  facts: Readonly<{ read: RuntimeOperationFact; write: RuntimeOperationFact }>,
  device: DeviceInfo = androidDevice,
) {
  const readClipboard = vi.fn(async () => 'copied text');
  const writeClipboard = vi.fn(async () => undefined);
  const runtimeFacts: RuntimeFacts<PlatformRuntimeOperations> = {
    device: { ...deviceShape(device), providerMode: 'local' },
    operations: clipboardRuntimeOperationFacts({
      unsupported: unavailable,
      ...facts,
    }) as RuntimeFacts<PlatformRuntimeOperations>['operations'],
  };
  const binding = {
    device,
    owner: localRuntimeOwner(device.platform as never),
    facts: runtimeFacts,
    operations: { readClipboard, writeClipboard },
    [Symbol.asyncDispose]: async () => {},
  } satisfies DeviceBinding<PlatformRuntimeOperations>;
  const inspectFacts: InspectDeviceRuntimeFacts = vi.fn(async () => runtimeFacts);
  const bindDevice = vi.fn(async (_device, use) =>
    narrowDeviceBinding(binding, use),
  ) as unknown as BindDeviceRuntime;
  return { readClipboard, writeClipboard, inspectFacts, bindDevice };
}

function request(positionals: string[]) {
  const sessionName = 'clipboard-session';
  const sessionStore = makeSessionStore();
  sessionStore.publish(sessionName, makeSession(sessionName, androidDevice));
  mockResolveTargetDevice.mockResolvedValue(androidDevice);
  return {
    sessionName,
    sessionStore,
    req: {
      token: 't',
      session: sessionName,
      command: 'clipboard',
      positionals,
      flags: {},
    },
    logPath: '/tmp/daemon.log',
  } as const;
}

test('clipboard read admits clipboardReadUse and reports the platform-labelled text', async () => {
  const spies = harness({ read: available, write: available });
  const response = await handleSessionClipboardCommand({
    ...request(['read']),
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });

  expect(response.ok).toBe(true);
  expect(response.ok && response.data).toEqual({
    platform: 'android',
    action: 'read',
    text: 'copied text',
  });
  expect(spies.bindDevice).toHaveBeenCalledWith(androidDevice, clipboardReadUse);
  expect(spies.writeClipboard).not.toHaveBeenCalled();
});

test('clipboard readiness follows runtime binding', async () => {
  const spies = harness({ read: available, write: available });
  const response = await handleSessionClipboardCommand({
    ...request(['read']),
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });

  expect(response.ok).toBe(true);
  expect(spies.bindDevice).toHaveBeenCalledTimes(1);
  expect(mockEnsureDeviceReady).toHaveBeenCalledTimes(1);
  const bindSpy = vi.mocked(spies.bindDevice);
  const bindOrder = bindSpy.mock.invocationCallOrder[0];
  const readyOrder = mockEnsureDeviceReady.mock.invocationCallOrder[0];
  expect(bindOrder).toBeDefined();
  expect(readyOrder).toBeDefined();
  expect(bindOrder!).toBeLessThan(readyOrder!);
});

test('clipboard write joins its positionals and reports the code-point length', async () => {
  const spies = harness({ read: available, write: available });
  const response = await handleSessionClipboardCommand({
    platformServices: daemonPlatformServicesFixture(),
    ...request(['write', 'hello', 'wörld']),
    ...spies,
  });

  expect(response.ok).toBe(true);
  expect(spies.writeClipboard).toHaveBeenCalledWith(
    expect.objectContaining({ text: 'hello wörld' }),
  );
  expect(response.ok && response.data).toMatchObject({
    platform: 'android',
    action: 'write',
    textLength: 11,
  });
  expect(spies.bindDevice).toHaveBeenCalledWith(androidDevice, clipboardWriteUse);
  expect(spies.readClipboard).not.toHaveBeenCalled();
});

// `clipboard write ""` clears the clipboard, so an empty string is a value the command must
// forward — not the missing argument the length check would otherwise reject.
test('clipboard write forwards an explicit empty string as a clear', async () => {
  const spies = harness({ read: available, write: available });
  const response = await handleSessionClipboardCommand({
    ...request(['write', '']),
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });

  expect(response.ok).toBe(true);
  expect(spies.writeClipboard).toHaveBeenCalledWith(expect.objectContaining({ text: '' }));
  expect(response.ok && response.data).toMatchObject({ action: 'write', textLength: 0 });
});

// ADR 0019 §9: the parsed subcommand selects exactly one use, so a request inspects facts once
// and binds once — never both halves, and never a bind per operation.
test.each([{ positionals: ['read'] }, { positionals: ['write', 'text'] }])(
  'clipboard $positionals.0 inspects facts once and binds once',
  async ({ positionals }) => {
    const spies = harness({ read: available, write: available });
    await handleSessionClipboardCommand({
      ...request(positionals),
      ...spies,
      platformServices: daemonPlatformServicesFixture(),
    });

    expect(spies.inspectFacts).toHaveBeenCalledTimes(1);
    expect(spies.bindDevice).toHaveBeenCalledTimes(1);
  },
);

test('an unadmitted cell refuses with the retired capability gate wording and its owner hint', async () => {
  const spies = harness({ read: unavailable, write: unavailable });
  const response = await handleSessionClipboardCommand({
    ...request(['read']),
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });

  expect(response.ok).toBe(false);
  if (!response.ok) {
    expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
    expect(response.error.message).toBe('clipboard is not supported on this device');
    expect(response.error.hint).toBe(unavailable.hint);
  }
  expect(spies.bindDevice).not.toHaveBeenCalled();
});

// Read and write are separate cells: a write-only refusal must not take the read down with it.
test('a write-only refusal still admits the read', async () => {
  const spies = harness({ read: available, write: unavailable });

  const write = await handleSessionClipboardCommand({
    platformServices: daemonPlatformServicesFixture(),
    ...request(['write', 'text']),
    ...spies,
  });
  expect(write.ok).toBe(false);

  const read = await handleSessionClipboardCommand({
    ...request(['read']),
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });
  expect(read.ok).toBe(true);
});

// #2685: on Android the read's route is the test IME, so a device without it refuses the read on
// the read cell's own fact — the write cell's shell verdict says nothing about that route.
test("an Android read-route refusal keeps the write cell's verdict out of the read answer", async () => {
  const readUnavailable = Object.freeze({
    available: false,
    reason: 'android_clipboard_read_route_unavailable' as const,
    hint: "The agent-device test IME is not this device's active input method.",
  });
  const spies = harness({ read: readUnavailable, write: available });

  const read = await handleSessionClipboardCommand({
    ...request(['read']),
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });
  expect(read.ok).toBe(false);
  if (!read.ok) {
    expect(read.error.code).toBe('UNSUPPORTED_OPERATION');
    expect(read.error.details?.reason).toBe(readUnavailable.reason);
    expect(read.error.hint).toBe(readUnavailable.hint);
  }
  expect(spies.readClipboard).not.toHaveBeenCalled();
});

test('an unknown subcommand fails before any device is resolved', async () => {
  const spies = harness({ read: available, write: available });
  const response = await handleSessionClipboardCommand({
    ...request(['paste']),
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });

  expect(response.ok).toBe(false);
  if (!response.ok) {
    expect(response.error.code).toBe('INVALID_ARGS');
    expect(response.error.message).toBe('clipboard requires a subcommand: read or write');
  }
  expect(spies.inspectFacts).not.toHaveBeenCalled();
});

// The retired leaf validated argument counts inside `dispatchCommand`, downstream of admission,
// so an over-argued read on an admitted device still reaches that same rejection.
test('clipboard read rejects extra arguments', async () => {
  const spies = harness({ read: available, write: available });
  await expect(
    handleSessionClipboardCommand({
      ...request(['read', 'extra']),
      ...spies,
      platformServices: daemonPlatformServicesFixture(),
    }),
  ).rejects.toThrow('clipboard read does not accept additional arguments');
});

test('clipboard write with no text argument reports how to clear instead', async () => {
  const spies = harness({ read: available, write: available });
  await expect(
    handleSessionClipboardCommand({
      ...request(['write']),
      ...spies,
      platformServices: daemonPlatformServicesFixture(),
    }),
  ).rejects.toThrow('clipboard write requires text (use "" to clear clipboard)');
});

const iosSimulator: DeviceInfo = {
  id: 'clipboard-runtime-sim-1',
  name: 'iPhone',
  platform: 'apple',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

async function onDarwin<T>(task: () => Promise<T>): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    return await task();
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

for (const action of ['read', 'write'] as const) {
  const positionals = action === 'read' ? ['read'] : ['write', 'text'];

  test(`clipboard ${action} refuses retirement during an inventory read before binding`, async () => {
    const spies = harness({ read: available, write: available });
    const input = request(positionals);
    const ref = input.sessionStore.lookup(input.sessionName)!;
    mockResolveTargetDevice.mockImplementationOnce(async () => {
      input.sessionStore.retire(ref);
      input.sessionStore.publish(input.sessionName, makeSession(input.sessionName, androidDevice));
      return androidDevice;
    });
    await expect(
      handleSessionClipboardCommand({
        platformServices: daemonPlatformServicesFixture(),
        ...input,
        req: { ...input.req, flags: { platform: 'android', serial: 'clipboard-other-5556' } },
        ...spies,
      }),
    ).rejects.toMatchObject({ details: { reason: 'session_lifetime_ended' } });
    expect(mockResolveTargetDevice).toHaveBeenCalledOnce();
    expect(spies.inspectFacts).not.toHaveBeenCalled();
    expect(spies.bindDevice).not.toHaveBeenCalled();
    expect(mockEnsureDeviceReady).not.toHaveBeenCalled();
    expect(spies.readClipboard).not.toHaveBeenCalled();
    expect(spies.writeClipboard).not.toHaveBeenCalled();
  });

  test(`clipboard ${action} refuses retirement during session resolution of a matching explicit selector before binding`, async () => {
    const spies = harness({ read: available, write: available }, iosSimulator);
    const input = request(positionals);
    const sessionName = input.sessionName;
    input.sessionStore.retire(input.sessionStore.lookup(sessionName)!);
    const ref = input.sessionStore.publish(sessionName, makeSession(sessionName, iosSimulator));
    const observeRunnerSession = vi.fn(async () => {
      input.sessionStore.retire(ref);
      input.sessionStore.publish(sessionName, makeSession(sessionName, iosSimulator));
      return { sessionId: `${iosSimulator.id}:1:1`, alive: true };
    });
    await expect(
      onDarwin(() =>
        handleSessionClipboardCommand({
          platformServices: daemonPlatformServicesFixture({
            appleSessionObservation: {
              observeRunnerSession,
              resolveSoleForegroundApp: async () => undefined,
            },
          }),
          ...input,
          sessionStore: input.sessionStore,
          req: { ...input.req, flags: { platform: 'ios', udid: iosSimulator.id } },
          ...spies,
        }),
      ),
    ).rejects.toMatchObject({ details: { reason: 'session_lifetime_ended' } });
    expect(observeRunnerSession).toHaveBeenCalledOnce();
    expect(mockResolveTargetDevice).not.toHaveBeenCalled();
    expect(spies.inspectFacts).not.toHaveBeenCalled();
    expect(spies.bindDevice).not.toHaveBeenCalled();
    expect(spies.readClipboard).not.toHaveBeenCalled();
    expect(spies.writeClipboard).not.toHaveBeenCalled();
  });
}

test('clipboard read succeeds without journaling after its admitted lifetime ends', async () => {
  const spies = harness({ read: available, write: available });
  const input = request(['read']);
  const retired = input.sessionStore.lookup(input.sessionName)!;
  const successor = makeSession(input.sessionName, androidDevice);
  spies.readClipboard.mockImplementationOnce(async () => {
    input.sessionStore.retire(retired);
    input.sessionStore.publish(input.sessionName, successor);
    return 'copied text';
  });
  const response = await handleSessionClipboardCommand({
    ...input,
    ...spies,
    platformServices: daemonPlatformServicesFixture(),
  });
  expect(response?.ok).toBe(true);
  expect(spies.readClipboard).toHaveBeenCalledOnce();
  expect(retired.session.actions).toEqual([]);
  expect(successor.actions).toEqual([]);
});
