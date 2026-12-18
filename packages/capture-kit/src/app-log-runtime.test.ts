import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type {
  AppLogBackgroundProcessRequest,
  AppLogCompletion,
  AppLogProcessTransport,
  AppLogRuntimeHost,
} from '@agent-device/contracts/app-log-runtime';
import type { DurableDescriptorCodec } from '@agent-device/contracts/durable-resource-envelope';
import { APP_LOG_ENVELOPE_FIXTURE } from './durable-resource-envelope.fixtures.ts';
import { createAppLogLiveHandle } from './app-log-live-handle.ts';
import { monitorPidScopedProcess } from './app-log-pid-monitor.ts';
import { controlledSleeps, processFixture } from './app-log-pid-process.fixtures.ts';
import {
  createAppLogRecoveryOperations,
  createAppLogStartResult,
  decodeAppLogProcessMarker,
} from './app-log-runtime.ts';

const completion: AppLogCompletion = {
  backend: 'android',
  outputPath: '/tmp/app.log',
  completedAt: 42,
};

function compileTimeProcessTransportProof(): void {
  const invalid: AppLogProcessTransport = {
    // @ts-expect-error A direct provider runtime is an owner, not a narrow process transport.
    mode: 'provider-runtime',
  };
  void invalid;
}
void compileTimeProcessTransportProof;

function compileTimeBackgroundCommandProof(): void {
  const invalid: AppLogBackgroundProcessRequest = {
    // @ts-expect-error Background commands require an explicit host/provider transport descriptor.
    command: { executable: 'adb', args: ['-s', 'serial-1', 'logcat'] },
    output: {
      write: async () => {},
      [Symbol.asyncDispose]: async () => {},
    },
  };
  void invalid;
}
void compileTimeBackgroundCommandProof;

function compileTimeAppLogHostPortProof(): void {
  // Each annotation is the claim: which port a host may read through, and which transport a
  // narrow process owner may hold. None of it is checkable at runtime, and none of it was —
  // the bodies these replace asserted the arity of a lambda written beside them, read a key
  // off an object literal they had just built, and called a template they had just defined.
  const readTail: AppLogRuntimeHost['outputs']['readTail'] = async (_path, _maxBytes) =>
    'existing suffix';
  const resolveSession: AppLogRuntimeHost['artifacts']['resolveSession'] = (sessionId) => ({
    outputPath: `/sessions/${sessionId}/app.log`,
    pidPath: `/sessions/${sessionId}/app-log.pid`,
  });
  const transport = {
    mode: 'transport-composed',
  } satisfies AppLogProcessTransport;
  void [readTail, resolveSession, transport];
}
void compileTimeAppLogHostPortProof;

test('app-log live handle makes finish and forced async disposal idempotent', async () => {
  const finish = vi.fn(async () => ({ status: 'completed', result: completion }) as const);
  const cleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);
  const handle = createAppLogLiveHandle({
    inspect: () => ({ backend: 'android', state: 'active', startedAt: 12 }),
    finish,
    forceCleanup: cleanup,
  });

  assert.deepEqual(handle.inspect(), { backend: 'android', state: 'active', startedAt: 12 });
  assert.deepEqual(await handle.finish(), { status: 'completed', result: completion });
  assert.deepEqual(await handle.finish(), { status: 'completed', result: completion });
  await handle[Symbol.asyncDispose]();
  await handle[Symbol.asyncDispose]();

  assert.equal(finish.mock.calls.length, 1);
  assert.equal(cleanup.mock.calls.length, 1);
});

test('app-log async disposal rejects when forced cleanup remains unconfirmed', async () => {
  const handle = createAppLogLiveHandle({
    inspect: () => ({ backend: 'android', state: 'failed', startedAt: 12 }),
    finish: async () => ({ status: 'completed', result: completion }),
    forceCleanup: async () => ({
      status: 'cleanup-pending',
      reason: 'ownership-fence-lost',
    }),
  });

  await assert.rejects(
    async () => await handle[Symbol.asyncDispose](),
    (error: unknown) =>
      error instanceof AppError && error.details?.reason === 'ownership-fence-lost',
  );
});

test('app-log async disposal normalizes a rejected cleanup and keeps its cause', async () => {
  const transportError = new Error('transport closed');
  const cleanup = vi
    .fn<() => Promise<{ status: 'cleaned' }>>()
    .mockRejectedValueOnce(transportError)
    .mockResolvedValueOnce({ status: 'cleaned' });
  const handle = createAppLogLiveHandle({
    inspect: () => ({ backend: 'android', state: 'failed', startedAt: 12 }),
    finish: async () => ({ status: 'completed', result: completion }),
    forceCleanup: cleanup,
  });

  await assert.rejects(
    async () => await handle[Symbol.asyncDispose](),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'cleanup-unconfirmed' &&
      error.details.retriable === true &&
      error.cause === transportError,
  );
  await handle[Symbol.asyncDispose]();
  assert.equal(cleanup.mock.calls.length, 2);
});

test('app-log async disposal normalizes a rejected cleanup whose value has no string form', async () => {
  const rejection: unknown = Object.create(null);
  const handle = createAppLogLiveHandle({
    inspect: () => ({ backend: 'android', state: 'failed', startedAt: 12 }),
    finish: async () => ({ status: 'completed', result: completion }),
    forceCleanup: async () => {
      throw rejection;
    },
  });

  await assert.rejects(
    async () => await handle[Symbol.asyncDispose](),
    (error: unknown) =>
      error instanceof AppError &&
      error.details?.reason === 'cleanup-unconfirmed' &&
      error.message === 'Durable resource cleanup could not be confirmed' &&
      error.cause === rejection,
  );
});

test('app-log start result retains pending ownership until explicit transfer', async () => {
  let cleanupCount = 0;
  const handle = createAppLogLiveHandle({
    inspect: () => ({ backend: 'android', state: 'active', startedAt: 12 }),
    finish: async () => ({ status: 'completed', result: completion }),
    forceCleanup: async () => {
      cleanupCount += 1;
      return { status: 'cleaned' };
    },
  });
  const result = createAppLogStartResult(handle, APP_LOG_ENVELOPE_FIXTURE);

  await result.pendingHandle[Symbol.asyncDispose]();
  assert.equal(cleanupCount, 1);

  const adopted = createAppLogStartResult(handle, APP_LOG_ENVELOPE_FIXTURE);
  assert.equal(adopted.pendingHandle.transfer(), handle);
  await adopted.pendingHandle[Symbol.asyncDispose]();
  assert.equal(cleanupCount, 1);
});

test('app-log recovery decodes only after exact-owner selection and fails closed', async () => {
  type Descriptor = Readonly<{ pid: number }>;
  const codec: DurableDescriptorCodec<Descriptor, 'app-log'> = {
    resourceKind: 'app-log',
    version: 2,
    encode: ({ pid }) => ({ pid }),
    decode: (body) =>
      typeof body.pid === 'number'
        ? { status: 'decoded', descriptor: { pid: body.pid } }
        : { status: 'invalid', message: 'pid is invalid' },
  };
  let reattachedDescriptor: Descriptor | undefined;
  const reattach = vi.fn(async (descriptor: Descriptor, _context: unknown) => {
    reattachedDescriptor = descriptor;
    return { status: 'missing' } as const;
  });
  const cleanup = vi.fn(
    async (_descriptor: Descriptor) => ({ status: 'already-missing' }) as const,
  );
  const operations = createAppLogRecoveryOperations({ codec, reattach, cleanup });

  assert.deepEqual(await operations.appLogReattach({ envelope: APP_LOG_ENVELOPE_FIXTURE }), {
    status: 'missing',
  });
  assert.equal(reattachedDescriptor?.pid, 42);
  assert.deepEqual(reattach.mock.calls[0]?.[1], {
    sessionId: APP_LOG_ENVELOPE_FIXTURE.sessionId,
    fence: APP_LOG_ENVELOPE_FIXTURE.fence,
  });

  const unsupported = {
    ...APP_LOG_ENVELOPE_FIXTURE,
    descriptor: { ...APP_LOG_ENVELOPE_FIXTURE.descriptor, version: 9 },
  };
  assert.deepEqual(await operations.appLogReattach({ envelope: unsupported }), {
    status: 'unreattachable',
    reason: 'descriptor-version-unsupported',
    message: 'Unsupported app-log descriptor version: 9',
    version: 9,
  });
  assert.deepEqual(await operations.appLogCleanup({ envelope: unsupported }), {
    status: 'cleanup-pending',
    reason: 'manual-recovery-required',
    message: 'Unsupported app-log descriptor version: 9',
  });
  assert.equal(cleanup.mock.calls.length, 0);
});

test('app-log process marker decoding keeps incomplete or corrupt state distinct from missing', () => {
  assert.deepEqual(decodeAppLogProcessMarker(undefined), {
    status: 'invalid',
    message: 'App-log process marker must be an object',
  });
  assert.deepEqual(decodeAppLogProcessMarker({ pid: 42, command: 'adb logcat' }), {
    status: 'invalid',
    message: 'App-log process marker startTime must be a non-empty string',
  });
  assert.deepEqual(
    decodeAppLogProcessMarker({ pid: 42, startTime: '12345', command: 'adb logcat' }),
    {
      status: 'decoded',
      marker: { pid: 42, startTime: '12345', command: 'adb logcat' },
    },
  );
});

test('the PID monitor retries a failed poll but ends when its owner cannot reach the device', async () => {
  const live = processFixture(
    Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>(),
  );
  const sleeps = controlledSleeps();
  const lost = new AppError('COMMAND_FAILED', 'lease gone', { reason: 'owner-unavailable' });
  const resolvePid = vi
    .fn()
    .mockRejectedValueOnce(new Error('pidof timed out'))
    .mockRejectedValueOnce(lost);
  const monitor = monitorPidScopedProcess({
    initialProcess: { pid: '123', process: live.process },
    stopped: () => false,
    setActive: vi.fn(),
    setState: vi.fn(),
    resolvePid,
    startProcess: vi.fn(),
    sleep: sleeps.sleep,
  });

  await vi.waitFor(() => assert.equal(sleeps.pending(), 1));
  sleeps.releaseNext();
  await vi.waitFor(() => assert.equal(sleeps.pending(), 1));
  sleeps.releaseNext();
  await assert.rejects(monitor, (error) => error === lost);
  assert.equal(resolvePid.mock.calls.length, 2);
  assert.equal(live.terminate.mock.calls.length, 1);
  assert.equal(live.dispose.mock.calls.length, 1);
});

test('an ending PID monitor waits for its child to exit even when terminate fails', async () => {
  const exit = Promise.withResolvers<{ stdout: string; stderr: string; exitCode: number }>();
  const live = processFixture(exit);
  const refused = new Error('terminate refused');
  live.terminate.mockImplementationOnce(async () => {
    throw refused;
  });
  const sleeps = controlledSleeps();
  const lost = new AppError('COMMAND_FAILED', 'lease gone', { reason: 'owner-unavailable' });
  let settled = false;
  const monitor = monitorPidScopedProcess({
    initialProcess: { pid: '123', process: live.process },
    stopped: () => false,
    setActive: vi.fn(),
    setState: vi.fn(),
    resolvePid: vi.fn().mockRejectedValue(lost),
    startProcess: vi.fn(),
    sleep: sleeps.sleep,
  }).finally(() => {
    settled = true;
  });

  await vi.waitFor(() => assert.equal(sleeps.pending(), 1));
  sleeps.releaseNext();
  await vi.waitFor(() => assert.equal(live.terminate.mock.calls.length, 1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(settled, false);
  assert.equal(live.dispose.mock.calls.length, 0);

  exit.resolve({ stdout: '', stderr: '', exitCode: 0 });
  await assert.rejects(monitor, (error) => error === refused);
  assert.equal(live.dispose.mock.calls.length, 1);
});
