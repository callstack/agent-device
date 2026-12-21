import { appLogResourceStore } from '@agent-device/capture-kit/app-log-durable-resource';
import { daemonPlatformServicesFixture } from '../../../../__tests__/support/platform-services-fixture.ts';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import type {
  AppLogCompletion,
  AppLogLiveSnapshot,
  AppLogRuntimeOperations,
} from '@agent-device/contracts/app-log-runtime';
import { applicationLifecycleOperationFacts } from '@agent-device/contracts/application-lifecycle-runtime';
import type { CleanupOutcome, FinishOutcome } from '@agent-device/contracts/durable-resource';
import {
  type DeviceBinding,
  type RuntimeOperationFact,
  localRuntimeOwner,
  narrowDeviceBinding,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import {
  createTestAppLogLiveHandle,
  unavailableDeploymentSnapshotAndShutdownOperationFacts,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { createAppLogStartResult, createDurableResourceEnvelope } from '@agent-device/capture-kit';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  createAppLogAdmissionLedger,
  type AppLogAdmissionLedger,
} from '../../../../resources/app-log-admission-ledger.ts';
import { handleSessionCommands } from '../../../../__tests__/support/handlers/session-command-harness.ts';
import type { BindDeviceRuntime } from '../../../../core/request-runtime-binding.ts';
import type { SessionStore } from '../../../../core/session-store.ts';
import {
  makeSession,
  makeSessionStore,
  makeTestAppLogResource,
  noopInvoke,
} from '../../../../__tests__/support/handlers/session-test-harness.ts';
import { fakeCreateCommandSurface } from '../../../../__tests__/support/command-surface-fake.ts';

const DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'sim-1',
  name: 'iPhone',
  kind: 'simulator',
  booted: true,
};

type RuntimeHarness = ReturnType<typeof createRuntimeHarness>;

let runtime: RuntimeHarness;
let admissionLedger: AppLogAdmissionLedger;

beforeEach(() => {
  runtime = createRuntimeHarness();
  admissionLedger = createAppLogAdmissionLedger();
});

test('logs requires an active session', async () => {
  const response = await runLogs(makeSessionStore(), 'missing', ['path']);
  expect(response?.ok).toBe(false);
  if (response?.ok === false) expect(response.error.code).toBe('SESSION_NOT_FOUND');
  expect(runtime.bind).not.toHaveBeenCalled();
});

test('logs rejects an invalid plan before binding a runtime', async () => {
  const { sessionStore, sessionName } = openSession();
  const response = await runLogs(sessionStore, sessionName, ['invalid'], {}, runtime.bindDevice);
  expect(response?.ok).toBe(false);
  if (response?.ok === false) expect(response.error.code).toBe('INVALID_ARGS');
  expect(runtime.boundUses()).toEqual([{ required: [], preferred: ['appLogInspect'] }]);
});

test('logs preserves whole-command unsupported precedence before parsing the action', async () => {
  runtime = createRuntimeHarness({ inspectAvailable: false });
  const { sessionStore, sessionName } = openSession();
  const response = await runLogs(sessionStore, sessionName, ['invalid'], {}, runtime.bindDevice);
  expect(response).toEqual({
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      message: 'logs is not supported on this device',
      hint: 'Use a runtime with app-log support.',
      details: { reason: 'owner-capability-missing' },
    },
  });
  expect(runtime.boundUses()).toEqual([{ required: [], preferred: ['appLogInspect'] }]);
});

test('logs reports a refused provider app-log fact with its typed reason', async () => {
  runtime = createRuntimeHarness({
    inspectFact: {
      available: false,
      reason: 'unsupported-provider-mode',
      hint: 'The provider owns this device, so its app log is not readable here.',
    },
  });
  const { sessionStore, sessionName } = openSession();

  const response = await runLogs(sessionStore, sessionName, ['path'], {}, runtime.bindDevice);

  expect(response).toEqual({
    ok: false,
    error: {
      code: 'UNSUPPORTED_OPERATION',
      message: 'logs is not supported on this device',
      hint: 'The provider owns this device, so its app log is not readable here.',
      details: { reason: 'unsupported-provider-mode' },
    },
  });
  expect(runtime.boundUses()).toEqual([{ required: [], preferred: ['appLogInspect'] }]);
});

test('logs path binds only inspect and preserves public status projection', async () => {
  const { sessionStore, sessionName } = openSession();
  const response = await runLogs(sessionStore, sessionName, ['path'], {}, runtime.bindDevice);
  expect(response).toMatchObject({
    ok: true,
    data: { active: false, state: 'inactive', backend: 'ios-simulator' },
  });
  expect(runtime.boundUses()).toEqual([
    { required: [], preferred: ['appLogInspect'] },
    { required: ['appLogInspect'], preferred: [] },
  ]);
  expect(runtime.inspect).toHaveBeenCalledOnce();
});

test('logs doctor binds only doctor and merges live-state notes', async () => {
  const { sessionStore, sessionName } = openSession();
  const session = sessionStore.get(sessionName)!;
  sessionStore.update(sessionStore.lookup(sessionName)!, {
    appLog: makeTestAppLogResource(session, {
      backend: 'ios-simulator',
      state: 'ended',
    }),
  });
  const response = await runLogs(sessionStore, sessionName, ['doctor'], {}, runtime.bindDevice);
  expect(response).toMatchObject({
    ok: true,
    data: {
      backend: 'ios-simulator',
      state: 'ended',
      checks: { simulatorLogStream: true },
    },
  });
  expect(runtime.boundUses()).toEqual([
    { required: [], preferred: ['appLogInspect'] },
    { required: ['appLogInspect', 'appLogDoctor'], preferred: [] },
  ]);
});

test.each([
  { action: ['mark', 'checkpoint'], expected: { marked: true } },
  { action: ['clear'], expected: { cleared: true } },
] as const)(
  'logs $action gates support and binds its exact inspect use',
  async ({ action, expected }) => {
    const { sessionStore, sessionName } = openSession();
    const response = await runLogs(sessionStore, sessionName, [...action], {}, runtime.bindDevice);
    expect(response).toMatchObject({ ok: true, data: expected });
    expect(runtime.boundUses()).toEqual([
      { required: [], preferred: ['appLogInspect'] },
      { required: ['appLogInspect'], preferred: [] },
    ]);
  },
);

test('logs mark appends in place without rotating an app.log that exceeds the size cap', async () => {
  const { sessionStore, sessionName } = openSession();
  const logPath = sessionStore.resolveAppLogPath(sessionStore.lookup(sessionName)!);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, 'existing line past cap\n');
  const inodeBefore = fs.lstatSync(logPath, { bigint: true }).ino;

  const response = await runLogs(
    sessionStore,
    sessionName,
    ['mark', 'mid-stream'],
    {},
    runtime.bindDevice,
    undefined,
    { AGENT_DEVICE_APP_LOG_MAX_BYTES: '1' },
  );

  expect(response).toMatchObject({
    ok: true,
    data: { path: logPath, marked: true, cursor: expect.stringMatching(/^[0-9a-f]+-\d+$/) },
  });
  expect(fs.existsSync(`${logPath}.1`)).toBe(false);
  expect(fs.lstatSync(logPath, { bigint: true }).ino).toBe(inodeBefore);
  expect(fs.readFileSync(logPath, 'utf8')).toMatch(
    /^existing line past cap\n\[agent-device\]\[mark\]\[[^\]]+\] mid-stream\n$/,
  );
});

test('logs mark redacts secrets matching AGENT_DEVICE_APP_LOG_REDACT_PATTERNS before writing', async () => {
  const { sessionStore, sessionName } = openSession();
  const response = await runLogs(
    sessionStore,
    sessionName,
    ['mark', 'Bearer secret-token checkpoint'],
    {},
    runtime.bindDevice,
    undefined,
    { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: 'Bearer\\s+\\S+' },
  );
  expect(response).toMatchObject({ ok: true, data: { marked: true } });

  const read = await runLogs(sessionStore, sessionName, ['read'], {}, runtime.bindDevice);
  expect(read).toMatchObject({
    ok: true,
    data: {
      entries: [{ kind: 'mark', message: '[REDACTED] checkpoint' }],
    },
  });
});

test('logs read isolates retained app logs across session lifetimes and colliding sanitized names', async () => {
  const { sessionStore, sessionName } = openSession('tenant:a/b');
  const firstMark = await runLogs(
    sessionStore,
    sessionName,
    ['mark', 'first-lifetime-secret'],
    {},
    runtime.bindDevice,
  );
  if (!firstMark?.ok) throw new Error('first mark failed');
  const firstCursor = String(firstMark.data?.cursor);

  const collidingName = 'tenant_a_b';
  expect(sessionStore.resolveSessionDir(sessionName)).toBe(
    sessionStore.resolveSessionDir(collidingName),
  );
  sessionStore.publish(collidingName, {
    ...makeSession(collidingName, { ...DEVICE, id: 'sim-2' }),
    appBundleId: 'com.example.app',
  });
  const collidingRead = await runLogs(
    sessionStore,
    collidingName,
    ['read'],
    {},
    runtime.bindDevice,
  );
  expect(collidingRead).toMatchObject({ ok: true, data: { entries: [] } });

  const firstRef = sessionStore.lookup(sessionName)!;
  sessionStore.retire(firstRef);
  sessionStore.publish(sessionName, {
    ...makeSession(sessionName, DEVICE),
    appBundleId: 'com.example.app',
  });

  const reopenedRead = await runLogs(sessionStore, sessionName, ['read'], {}, runtime.bindDevice);
  expect(reopenedRead).toMatchObject({ ok: true, data: { entries: [] } });

  const staleCursorRead = await runLogs(
    sessionStore,
    sessionName,
    ['read', '', firstCursor],
    {},
    runtime.bindDevice,
  );
  expect(staleCursorRead).toMatchObject({
    ok: false,
    error: { details: { reason: 'APP_LOG_CURSOR_EXPIRED' } },
  });
});

test('logs read returns parsed entries after the cursor a mark returned, without starting a stream', async () => {
  const { sessionStore, sessionName } = openSession();
  const logPath = sessionStore.resolveAppLogPath(sessionStore.lookup(sessionName)!);
  const first = await runLogs(sessionStore, sessionName, ['mark', 'first'], {}, runtime.bindDevice);
  if (!first?.ok) throw new Error('logs mark failed');
  fs.appendFileSync(logPath, '11-30 17:22:12.286 W/SoLoader( 2234): Initializing SoLoader: 0\n');
  await runLogs(sessionStore, sessionName, ['mark', 'second'], {}, runtime.bindDevice);
  runtime.resetUses();

  const response = await runLogs(
    sessionStore,
    sessionName,
    ['read', '', String(first.data?.cursor)],
    {},
    runtime.bindDevice,
  );

  expect(response).toMatchObject({
    ok: true,
    data: {
      path: logPath,
      active: false,
      backend: 'ios-simulator',
      limit: 100,
      entries: [
        { kind: 'log', level: 'warning', source: 'SoLoader', pid: 2234 },
        { kind: 'mark', message: 'second' },
      ],
    },
  });
  expect(runtime.boundUses()).toEqual([
    { required: [], preferred: ['appLogInspect'] },
    { required: ['appLogInspect'], preferred: [] },
  ]);
  expect(sessionStore.requireCurrent(sessionStore.lookup(sessionName)!).appLog).toBeUndefined();
});

test('logs stop uses the adopted handle after the required support bind', async () => {
  const { sessionStore, sessionName } = openSession();
  await expectStarted(await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice));
  runtime.resetUses();
  const response = await runLogs(sessionStore, sessionName, ['stop'], {}, runtime.bindDevice);
  expect(response).toMatchObject({ ok: true, data: { stopped: true } });
  expect(runtime.boundUses()).toEqual([
    { required: [], preferred: ['appLogInspect'] },
    { required: ['appLogInspect'], preferred: [] },
  ]);
  expect(runtime.finish).toHaveBeenCalledOnce();
  expect(sessionStore.get(sessionName)?.appLog).toBeUndefined();
  expect(readRecord(sessionStore, sessionName)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed' },
  });
});

test('logs stop reports owed cleanup as retryable, keeps the failed stream, and stops on retry', async () => {
  runtime = createRuntimeHarness({
    liveSnapshot: {
      backend: 'ios-simulator',
      state: 'failed',
      startedAt: 1_712_040_000_000,
      failure: { code: 'COMMAND_FAILED', reason: 'owner-unavailable', message: 'Lease closed.' },
    },
  });
  runtime.finish.mockResolvedValueOnce({
    status: 'cleanup-pending',
    reason: 'transport-failed',
    message: 'cleanup failed',
  });
  runtime.forceCleanup.mockResolvedValueOnce({
    status: 'cleanup-pending',
    reason: 'transport-failed',
  });
  const { sessionStore, sessionName } = openSession();
  await expectStarted(await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice));
  const failure = {
    state: 'failed',
    failureCode: 'COMMAND_FAILED',
    failureReason: 'owner-unavailable',
    failureMessage: 'Lease closed.',
  };

  const pending = await runLogs(sessionStore, sessionName, ['stop'], {}, runtime.bindDevice);
  expect(pending).toMatchObject({
    ok: false,
    error: {
      code: 'COMMAND_FAILED',
      retriable: true,
      details: { reason: 'transport-failed', cleanupStatus: 'cleanup-pending', ...failure },
    },
  });
  expect(sessionStore.get(sessionName)?.appLog).toBeDefined();

  const retried = await runLogs(sessionStore, sessionName, ['stop'], {}, runtime.bindDevice);
  expect(retried).toMatchObject({ ok: true, data: { stopped: true, ...failure } });
  // The retry repeats only the owed cleanup, not the finish.
  expect(runtime.finish).toHaveBeenCalledOnce();
  expect(runtime.forceCleanup).toHaveBeenCalledTimes(2);
  expect(sessionStore.get(sessionName)?.appLog).toBeUndefined();
});

test('logs stop judges only its own session when a replacement takes the name during cleanup', async () => {
  const { sessionStore, sessionName } = openSession();
  await expectStarted(await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice));
  const replacementLog = makeTestAppLogResource(
    { name: sessionName, device: DEVICE },
    { backend: 'ios-simulator' },
  );
  runtime.finish.mockImplementationOnce(async () => {
    const stopping = sessionStore.lookup(sessionName)!;
    sessionStore.retire(stopping);
    sessionStore.publish(sessionName, {
      ...makeSession(sessionName, DEVICE),
      appLog: replacementLog,
    });
    return {
      status: 'completed',
      result: { backend: 'ios-simulator', outputPath: '/tmp/app.log', completedAt: 1 },
    };
  });

  const response = await runLogs(sessionStore, sessionName, ['stop'], {}, runtime.bindDevice);

  expect(response).toMatchObject({ ok: true, data: { stopped: true } });
  expect(sessionStore.get(sessionName)?.appLog).toBe(replacementLog);
  expect(replacementLog.handle.inspect().state).toBe('active');
});

test('logs start persists the durable envelope before adopting the live handle', async () => {
  const { sessionStore, sessionName } = openSession();
  await expectStarted(await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice));
  expect(runtime.start.mock.calls[0]?.[0].appBundleId).toBe('com.example.app');
  expect(sessionStore.get(sessionName)?.appLog).toBeDefined();
  expect(readRecord(sessionStore, sessionName)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open', sessionId: sessionName, metadata: { phase: 'active' } },
  });
  expect(runtime.boundUses()).toEqual([
    { required: [], preferred: ['appLogInspect'] },
    { required: ['appLogInspect', 'appLogStart'], preferred: [] },
  ]);
});

test.each([
  { action: ['start'], message: /logs start requires an app session/ },
  {
    action: ['clear'],
    flags: { restart: true },
    message: /logs clear --restart requires an app session/,
  },
] as const)(
  '$action proves the app session before binding start operations',
  async ({ action, flags = {}, message }) => {
    const { sessionStore, sessionName } = openSession();
    sessionStore.update(sessionStore.lookup(sessionName)!, { appBundleId: undefined });

    const response = await runLogs(
      sessionStore,
      sessionName,
      [...action],
      flags,
      runtime.bindDevice,
    );

    expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
    if (response?.ok === false) expect(response.error.message).toMatch(message);
    expect(runtime.boundUses()).toEqual([{ required: [], preferred: ['appLogInspect'] }]);
    expect(runtime.start).not.toHaveBeenCalled();
  },
);

test('logs clear --restart finishes generation one before adopting generation two', async () => {
  const { sessionStore, sessionName } = openSession();
  await expectStarted(await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice));
  const response = await runLogs(
    sessionStore,
    sessionName,
    ['clear'],
    { restart: true },
    runtime.bindDevice,
  );
  expect(response).toMatchObject({ ok: true, data: { cleared: true, restarted: true } });
  expect(readRecord(sessionStore, sessionName)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'open',
      fence: { generation: 2 },
      metadata: { phase: 'active' },
    },
  });
});

test.each([
  { relaunched: true, expected: { relaunched: true } },
  { relaunched: false, expected: {} },
])(
  'logs start reports relaunched only when the start relaunched the app ($relaunched)',
  async ({ relaunched, expected }) => {
    runtime = createRuntimeHarness({ relaunched });
    const { sessionStore, sessionName } = openSession();
    const started = await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice);
    expect(started).toEqual({
      ok: true,
      data: {
        path: expect.any(String),
        started: true,
        ...expected,
        cursor: expect.stringMatching(/^[0-9a-f]+-0$/),
      },
    });
  },
);

test('cancellation after native start persists recovery truth and cleans the pending handle', async () => {
  const { sessionStore, sessionName } = openSession();
  const response = await runLogs(
    sessionStore,
    sessionName,
    ['start'],
    {},
    runtime.bindDevice,
    () => {
      throw new AppError('CANCELED', 'request canceled');
    },
  );
  expect(response?.ok).toBe(false);
  expect(runtime.forceCleanup).toHaveBeenCalledOnce();
  expect(sessionStore.get(sessionName)?.appLog).toBeUndefined();
  expect(readRecord(sessionStore, sessionName)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed' },
  });
});

test('rejected pending cleanup retains cleanup-pending record and blocks replacement', async () => {
  runtime.forceCleanup.mockResolvedValue({
    status: 'cleanup-pending',
    reason: 'cleanup-unconfirmed',
  });
  const { sessionStore, sessionName } = openSession();
  const canceled = await runLogs(
    sessionStore,
    sessionName,
    ['start'],
    {},
    runtime.bindDevice,
    () => {
      throw new AppError('CANCELED', 'request canceled');
    },
  );
  expect(canceled?.ok).toBe(false);
  expect(readRecord(sessionStore, sessionName)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open', metadata: { phase: 'cleanup-pending' } },
  });
  runtime.bind.mockClear();
  const replacement = await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice);
  expect(replacement?.ok).toBe(false);
  if (replacement?.ok === false) {
    expect(replacement.error.details?.reason).toBe('cleanup-unconfirmed');
  }
  expect(runtime.start).not.toHaveBeenCalledTimes(2);
});

test('post-transfer SessionStore failure disposes the transferred handle and preserves primary error', async () => {
  const { sessionStore, sessionName } = openSession();
  const primary = new Error('store adoption failed');
  vi.spyOn(sessionStore, 'update').mockImplementationOnce(() => {
    throw primary;
  });
  const response = await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice);
  expect(response?.ok).toBe(false);
  if (response?.ok === false) expect(response.error.message).toBe(primary.message);
  expect(runtime.forceCleanup).toHaveBeenCalledOnce();
});

// An invalid rule refuses the binding and state-changing logs actions before they run: the
// same admission the network handler gives, ahead of the first query or file change.
test('logs start, clear --restart, and mark refuse an invalid redaction rule before binding', async () => {
  const { sessionStore, sessionName } = openSession();
  for (const [positionals, flags] of [
    [['start'], {}],
    [['mark', 'checkpoint'], {}],
    [['clear'], { restart: true }],
  ] as const) {
    const bindDevice = vi.fn();
    const response = await runLogs(
      sessionStore,
      sessionName,
      [...positionals],
      flags,
      bindDevice as unknown as BindDeviceRuntime,
      undefined,
      { AGENT_DEVICE_APP_LOG_REDACT_PATTERNS: '(' },
    );
    expect(response?.ok).toBe(false);
    if (response?.ok === false) {
      expect(response.error.message).toContain('AGENT_DEVICE_APP_LOG_REDACT_PATTERNS');
    }
    expect(bindDevice).not.toHaveBeenCalled();
  }
});

function openSession(sessionName = 'logs-session') {
  const sessionStore = makeSessionStore();
  sessionStore.publish(sessionName, {
    ...makeSession(sessionName, DEVICE),
    appBundleId: 'com.example.app',
  });
  return { sessionStore, sessionName };
}

async function runLogs(
  sessionStore: SessionStore,
  sessionName: string,
  positionals: string[],
  flags: Record<string, unknown> = {},
  bindDevice?: BindDeviceRuntime,
  throwIfCanceled?: () => void,
  env?: NodeJS.ProcessEnv,
) {
  return await handleSessionCommands({
    host: createTestHostEnvironment(env ? { env } : undefined),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req: { token: 't', session: sessionName, command: 'logs', positionals, flags },
    sessionName,
    logPath: '/tmp/daemon.log',
    sessionStore,
    invoke: noopInvoke,
    bindDevice,
    appLogAdmissionLedger: admissionLedger,
    throwIfCanceled,
  });
}

async function expectStarted(response: Awaited<ReturnType<typeof runLogs>>) {
  expect(response).toMatchObject({ ok: true, data: { started: true } });
}

function readRecord(sessionStore: SessionStore, sessionName: string) {
  return appLogResourceStore.read(
    appLogResourceStore.resolvePath(sessionStore.resolveSessionDir(sessionName)),
  );
}

function createRuntimeHarness(
  options: {
    inspectAvailable?: boolean;
    inspectFact?: RuntimeOperationFact;
    relaunched?: boolean;
    liveSnapshot?: AppLogLiveSnapshot;
  } = {},
) {
  const owner = localRuntimeOwner('apple');
  const inspect = vi.fn(async () => ({ backend: 'ios-simulator' as const }));
  const doctor = vi.fn(async () => ({
    backend: 'ios-simulator' as const,
    checks: { simulatorLogStream: true },
    notes: [] as string[],
  }));
  const finish = vi.fn<() => Promise<FinishOutcome<AppLogCompletion>>>(async () => ({
    status: 'completed' as const,
    result: {
      backend: 'ios-simulator' as const,
      outputPath: '/tmp/app.log',
      completedAt: Date.now(),
    },
  }));
  const forceCleanup = vi.fn<() => Promise<CleanupOutcome>>(async () => ({
    status: 'cleaned',
  }));
  const start = vi.fn<AppLogRuntimeOperations['appLogStart']>(async (input) => {
    const handle = createTestAppLogLiveHandle({
      inspect: () =>
        options.liveSnapshot ?? {
          backend: 'ios-simulator',
          state: 'active',
          startedAt: 1_712_040_000_000,
        },
      finish,
      forceCleanup,
    });
    const envelope = createDurableResourceEnvelope({
      resourceKind: 'app-log',
      sessionId: input.sessionId,
      device: { id: DEVICE.id, family: DEVICE.platform, appleOs: 'ios', kind: DEVICE.kind },
      owner,
      fence: input.fence,
      lifecycle: 'open',
      descriptor: { version: 1, body: { outputPath: input.outputPath } },
    });
    return createAppLogStartResult(handle, envelope, { relaunched: options.relaunched });
  });
  const operations: DeviceBinding<PlatformRuntimeOperations>['operations'] = {
    appLogInspect: inspect,
    appLogDoctor: doctor,
    appLogStart: start,
    appLogReattach: async () => ({ status: 'missing' }),
    appLogCleanup: async () => ({ status: 'cleaned' }),
    networkDump: async (input) => ({
      source: 'app-log',
      backend: 'ios-simulator',
      dump: {
        path: '/tmp/app.log',
        exists: false,
        scannedLines: 0,
        matchedLines: 0,
        entries: [],
        include: input.include,
        limits: {
          maxEntries: input.maxEntries,
          maxPayloadChars: input.maxPayloadChars,
          maxScanLines: input.maxScanLines,
        },
      },
      notes: [],
    }),
  };
  const uses: Array<{
    required: readonly string[];
    preferred: readonly string[];
    conditional?: readonly string[];
  }> = [];
  const bind = vi.fn(
    async (device: DeviceInfo): Promise<DeviceBinding<PlatformRuntimeOperations>> => ({
      device,
      owner,
      facts: {
        device: {
          family: device.platform,
          appleOs: 'ios',
          kind: device.kind,
          providerMode: 'local',
        },
        operations: {
          appLogInspect:
            options.inspectFact ??
            (options.inspectAvailable === false
              ? {
                  available: false,
                  reason: 'owner-capability-missing',
                  hint: 'Use a runtime with app-log support.',
                }
              : { available: true }),
          appLogDoctor: { available: true },
          appLogStart: { available: true },
          appLogReattach: { available: true },
          appLogCleanup: { available: true },
          appState: { available: false, reason: 'owner-capability-missing' },
          networkDump: { available: true },
          screenRecordingStart: unavailableRecording,
          screenRecordingReattach: unavailableRecording,
          screenRecordingCleanup: unavailableRecording,
          ensureReady: { available: true as const },
          bootTarget: { available: true as const },
          bootTargetHeadless: unavailableRecording,
          listApps: unavailableRecording,
          ...unavailableDeploymentSnapshotAndShutdownOperationFacts,
          ...applicationLifecycleOperationFacts({
            resolveOpenTarget: unavailableRecording,
            prepareApplicationOpen: unavailableRecording,
            openApplication: unavailableRecording,
            applyRuntimeHints: unavailableRecording,
            clearRuntimeHints: unavailableRecording,
            closeApplication: unavailableRecording,
            finalizeApplicationClose: unavailableRecording,
            prepareAppleRunner: unavailableRecording,
            configureProviderPortReverse: unavailableRecording,
          }),
        },
      },
      operations,
      [Symbol.asyncDispose]: async () => {},
    }),
  );
  const bindDevice: BindDeviceRuntime = async (device, use) => {
    uses.push({
      required: use.required,
      preferred: use.preferred,
      ...(use.conditional === undefined ? {} : { conditional: use.conditional }),
    });
    return narrowDeviceBinding(await bind(device), use);
  };
  return {
    bind,
    bindDevice,
    boundUses: () =>
      uses.map((use) => ({
        required: [...use.required],
        preferred: [...use.preferred],
        ...(use.conditional === undefined ? {} : { conditional: [...use.conditional] }),
      })),
    resetUses: () => {
      uses.length = 0;
    },
    inspect,
    doctor,
    start,
    finish,
    forceCleanup,
  };
}

const unavailableRecording = Object.freeze({
  available: false as const,
  reason: 'owner-capability-missing' as const,
});

test('logs clear --restart leaves successor files intact after finish outlives its lifetime', async () => {
  const { sessionStore, sessionName } = openSession();
  await expectStarted(await runLogs(sessionStore, sessionName, ['start'], {}, runtime.bindDevice));
  const ref = sessionStore.lookup(sessionName)!;
  const logPath = sessionStore.resolveAppLogPath(ref);
  let successorLogPath = '';
  runtime.finish.mockImplementationOnce(async () => {
    sessionStore.retire(ref);
    const successor = sessionStore.publish(sessionName, { ...ref.session, appLog: undefined });
    successorLogPath = sessionStore.resolveAppLogPath(successor);
    fs.mkdirSync(path.dirname(successorLogPath), { recursive: true });
    fs.writeFileSync(successorLogPath, 'successor log');
    fs.writeFileSync(`${successorLogPath}.1`, 'successor rotated log');
    return {
      status: 'completed',
      result: { backend: 'ios-simulator', outputPath: logPath, completedAt: Date.now() },
    };
  });
  const response = await runLogs(
    sessionStore,
    sessionName,
    ['clear'],
    { restart: true },
    runtime.bindDevice,
  );
  expect(response).toMatchObject({
    ok: false,
    error: { details: { reason: 'session_lifetime_ended' } },
  });
  expect(successorLogPath).not.toBe(logPath);
  expect(fs.readFileSync(successorLogPath, 'utf8')).toBe('successor log');
  expect(fs.readFileSync(`${successorLogPath}.1`, 'utf8')).toBe('successor rotated log');
  expect(runtime.start).toHaveBeenCalledOnce();
});
