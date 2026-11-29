import { expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createDurableResourceEnvelope } from '../durable-resource-envelope.ts';
import {
  createTestCaptureDefinition,
  makeDurableCaptureContext,
  makeDurableCaptureStartResult,
  testCaptureDefinition,
  testCaptureStore,
  TEST_CAPTURE_KIND,
} from './durable-capture.fixtures.ts';
import { recoverDurableCaptureResourcesAfterDaemonLock } from './recovery.ts';

test('generic recovery terminalizes missing native authority through one exact control', async () => {
  const context = makeDurableCaptureContext();
  testCaptureStore.write(
    context.resourcePath,
    createDurableResourceEnvelope({
      resourceKind: TEST_CAPTURE_KIND,
      sessionId: context.sessionName,
      device: { id: 'emulator-5554', family: 'android', kind: 'emulator' },
      owner: localRuntimeOwner('android'),
      fence: { token: 'fence', generation: 1 },
      lifecycle: 'open',
      descriptor: { version: 1, body: { pid: 123 } },
    }),
  );
  const dispose = vi.fn(async () => {});

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: testCaptureDefinition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
      acquireControl: async () => ({
        reattach: async () => ({ status: 'missing' }),
        cleanup: async () => ({ status: 'already-missing' }),
        [Symbol.asyncDispose]: dispose,
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });
  expect(dispose).toHaveBeenCalledOnce();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'completed',
      metadata: { phase: 'completed', recoveryStatus: 'already-missing' },
    },
  });
});

/**
 * Descriptor cleanup is destructive, so terminal admission has to decide before it, not after it ran.
 * Recovery read the record while it was open, then acquired authority; a finish committed the record
 * during that window. Nothing may be removed from a committed record, so this attempt settles without
 * touching the descriptor the committing finish owns.
 */
test('generic recovery removes nothing from a record that committed while authority was acquired', async () => {
  const context = makeDurableCaptureContext();
  testCaptureStore.write(
    context.resourcePath,
    createDurableResourceEnvelope({
      resourceKind: TEST_CAPTURE_KIND,
      sessionId: context.sessionName,
      device: {
        id: context.device.id,
        family: context.device.platform,
        kind: context.device.kind,
      },
      owner: context.owner,
      fence: context.fence,
      lifecycle: 'open',
      descriptor: { version: 1, body: { pid: 123 } },
    }),
  );
  const cleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: testCaptureDefinition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
      acquireControl: async () => {
        // Another caller commits while this recovery holds authority and has not cleaned yet.
        commitCommittedRecord(context.resourcePath);
        return {
          reattach: async () =>
            ({
              status: 'unreattachable',
              reason: 'transport-not-reattachable',
              message: 'no live control',
            }) as const,
          cleanup,
          [Symbol.asyncDispose]: async () => {},
        };
      },
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });

  expect(cleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed', metadata: { phase: 'completed' } },
  });
});

/** Commits the record a recovery is working on, through the same fence that record names. */
function commitCommittedRecord(resourcePath: string): void {
  const record = testCaptureStore.read(resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected a decodable test capture record');
  testCaptureStore.write(resourcePath, {
    ...record.envelope,
    lifecycle: 'completed',
    metadata: { ...(record.envelope.metadata ?? {}), phase: 'completed' },
  });
}

test('a canceled recovery scope acquires no control for the records it has not reached', async () => {
  const context = makeDurableCaptureContext();
  testCaptureStore.write(
    context.resourcePath,
    createDurableResourceEnvelope({
      resourceKind: TEST_CAPTURE_KIND,
      sessionId: context.sessionName,
      device: { id: 'emulator-5554', family: 'android', kind: 'emulator' },
      owner: localRuntimeOwner('android'),
      fence: { token: 'fence', generation: 1 },
      lifecycle: 'open',
      descriptor: { version: 1, body: { pid: 123 } },
    }),
  );
  const controller = new AbortController();
  controller.abort(new Error('daemon shutting down'));
  const acquireControl = vi.fn();

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: testCaptureDefinition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: {
        signal: controller.signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
      acquireControl,
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 0, retained: 1 });
  expect(acquireControl).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open' },
  });
});

function writeOpenRecord(context: ReturnType<typeof makeDurableCaptureContext>): void {
  testCaptureStore.write(
    context.resourcePath,
    createDurableResourceEnvelope({
      resourceKind: TEST_CAPTURE_KIND,
      sessionId: context.sessionName,
      device: { id: 'emulator-5554', family: 'android', kind: 'emulator' },
      owner: localRuntimeOwner('android'),
      fence: context.fence,
      lifecycle: 'open',
      descriptor: { version: 1, body: { pid: 123 } },
      metadata: { phase: 'active' },
    }),
  );
}

const recoveryScope = {
  signal: new AbortController().signal,
  diagnostics: { emit: () => {} },
  progress: { report: () => {} },
};

test('a finish settlement exports a reattached capture instead of discarding it', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const started = makeDurableCaptureStartResult(context, {
    finish: { status: 'completed', result: { outputPath: '/tmp/kept.mp4', completedAt: 7 } },
  });

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material'),
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      reattachedSettlement: 'finish',
      acquireControl: async () => ({
        reattach: async () => ({ status: 'active', handle: started.handle }),
        cleanup: async () => ({ status: 'cleaned' }),
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });
  expect(started.finish).toHaveBeenCalledOnce();
  expect(started.forceCleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'completed',
      metadata: { phase: 'completed', completion: { outputPath: '/tmp/kept.mp4', completedAt: 7 } },
    },
  });
});

test('a finish settlement that cannot export keeps the record open with its material', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const started = makeDurableCaptureStartResult(context, {
    finishError: new Error('adb timed out after 5000ms'),
  });
  const diagnostics: string[] = [];

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material'),
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      reattachedSettlement: 'finish',
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.phase),
      acquireControl: async () => ({
        reattach: async () => ({ status: 'active', handle: started.handle }),
        cleanup: async () => ({ status: 'cleaned' }),
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 0, retained: 1 });
  expect(started.forceCleanup).not.toHaveBeenCalled();
  expect(diagnostics).toEqual(['test_capture_recovery_failed']);
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open' },
  });
});

test('a retained descriptor cleanup writes its outcome once, not on every retry', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const write = vi.fn(testCaptureStore.write);
  const definition = createTestCaptureDefinition({ ...testCaptureStore, write });
  const recover = async () =>
    await recoverDurableCaptureResourcesAfterDaemonLock({
      definition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      acquireControl: async () => ({
        reattach: async () =>
          ({ status: 'unreattachable', reason: 'transport-not-reattachable' }) as const,
        cleanup: async () => ({ status: 'cleanup-pending', reason: 'owner-unavailable' }) as const,
        [Symbol.asyncDispose]: async () => {},
      }),
    });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(recover()).resolves.toEqual({ scanned: 1, recovered: 0, retained: 1 });
  }
  expect(write).toHaveBeenCalledOnce();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'open',
      metadata: { phase: 'cleanup-pending', cleanupPendingReason: 'owner-unavailable' },
    },
  });
});

test('a finish settlement counts a record another caller committed first as settled', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const started = makeDurableCaptureStartResult(context);

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material'),
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      reattachedSettlement: 'finish',
      acquireControl: async () => {
        commitCommittedRecord(context.resourcePath);
        return {
          reattach: async () => ({ status: 'active', handle: started.handle }),
          cleanup: async () => ({ status: 'cleaned' }),
          [Symbol.asyncDispose]: async () => {},
        };
      },
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });
  expect(started.finish).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed', metadata: { phase: 'completed' } },
  });
});

test.each([
  { caseName: 'waits for an owner it could not reach', settlement: 'finish', cleaned: false },
  { caseName: 'cleans up after it by default', settlement: undefined, cleaned: true },
] as const)(
  'recovery that could not reach a capture owner $caseName',
  async ({ settlement, cleaned }) => {
    const context = makeDurableCaptureContext();
    writeOpenRecord(context);
    // The owner answers the cleanup that follows, as a device whose adb came back would.
    const cleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);

    await expect(
      recoverDurableCaptureResourcesAfterDaemonLock({
        definition: createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material'),
        sessionsDir: context.sessionsDir,
        resolveSessionDir: context.resolveSessionDir,
        scope: recoveryScope,
        ...(settlement === undefined ? {} : { reattachedSettlement: settlement }),
        acquireControl: async () => ({
          reattach: async () =>
            ({ status: 'unreattachable', reason: 'owner-unavailable' }) as const,
          cleanup,
          [Symbol.asyncDispose]: async () => {},
        }),
      }),
    ).resolves.toEqual({ scanned: 1, recovered: cleaned ? 1 : 0, retained: cleaned ? 0 : 1 });
    expect(cleanup).toHaveBeenCalledTimes(cleaned ? 1 : 0);
    expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
      status: 'decoded',
      envelope: cleaned
        ? { lifecycle: 'completed' }
        : { lifecycle: 'open', metadata: { phase: 'active' } },
    });
  },
);

test('a finish settlement that finds nothing to export runs the descriptor cleanup', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const started = makeDurableCaptureStartResult(context, {
    finishError: new AppError('COMMAND_FAILED', 'nothing playable', {
      reason: 'transport-not-reattachable',
    }),
  });
  const cleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material'),
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      reattachedSettlement: 'finish',
      acquireControl: async () => ({
        reattach: async () => ({ status: 'active', handle: started.handle }),
        cleanup,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });
  expect(cleanup).toHaveBeenCalledOnce();
  expect(started.forceCleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed' },
  });
});

test.each([
  {
    caseName: 'a live capture without finishing or disposing it',
    reattached: 'active',
  },
  {
    caseName: 'one whose owner could not be reached',
    reattached: 'unreattachable',
  },
] as const)('a retaining settlement keeps $caseName', async ({ reattached }) => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const started = makeDurableCaptureStartResult(context);
  const cleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);
  const write = vi.fn(testCaptureStore.write);

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: createTestCaptureDefinition(
        { ...testCaptureStore, write },
        'preserve-retry-material',
      ),
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      reattachedSettlement: 'retain',
      acquireControl: async () => ({
        reattach: async () =>
          reattached === 'active'
            ? ({ status: 'active', handle: started.handle } as const)
            : ({ status: 'unreattachable', reason: 'owner-unavailable' } as const),
        cleanup,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 0, retained: 1 });
  expect(started.finish).not.toHaveBeenCalled();
  expect(started.forceCleanup).not.toHaveBeenCalled();
  expect(cleanup).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test.each([
  { caseName: 'found missing', reattached: { status: 'missing' } },
  {
    caseName: 'left only to its descriptor cleanup',
    reattached: { status: 'unreattachable', reason: 'transport-not-reattachable' },
  },
] as const)(
  'a retaining settlement still settles a capture its reattach $caseName',
  async ({ reattached }) => {
    const context = makeDurableCaptureContext();
    writeOpenRecord(context);

    await expect(
      recoverDurableCaptureResourcesAfterDaemonLock({
        definition: testCaptureDefinition,
        sessionsDir: context.sessionsDir,
        resolveSessionDir: context.resolveSessionDir,
        scope: recoveryScope,
        reattachedSettlement: 'retain',
        acquireControl: async () => ({
          reattach: async () => reattached,
          cleanup: async () => ({ status: 'cleaned' }),
          [Symbol.asyncDispose]: async () => {},
        }),
      }),
    ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });
  },
);
