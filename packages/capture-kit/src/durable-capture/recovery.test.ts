import { expect, test, vi } from 'vitest';
import type { CleanupOutcome } from '@agent-device/contracts/durable-resource';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { createDurableResourceEnvelope } from '../durable-resource-envelope.ts';
import {
  createTestCaptureDefinition,
  makeDurableCaptureContext,
  testCaptureDefinition,
  testCaptureStore,
  TEST_CAPTURE_KIND,
} from './durable-capture.fixtures.ts';
import { recoverDurableCaptureResourcesAfterDaemonLock } from './recovery.ts';
import { readDurableCaptureSettledByRecovery } from './transitions.ts';

test('generic recovery settles missing native authority through the exact owner cleanup', async () => {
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
      // A missing answer without a cause proves no disposal; the owner's cleanup confirmed it.
      metadata: { phase: 'completed', cleanupStatus: 'already-missing' },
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

/**
 * The reattached handle's cleanup proves the owner gone with read-only device probes before it stops or
 * deletes anything. A request canceled during that proof leaves the open record for the next request
 * and runs no descriptor cleanup. The next request's proof settles it with the device's cause.
 */
test('a recovery canceled during the handle proof keeps the record open for the next request', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const canceled = new AbortController();
  const reason = new Error('request canceled');
  const cleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);
  const recover = async (
    signal: AbortSignal,
    forceCleanup: (signal?: AbortSignal) => Promise<CleanupOutcome>,
  ) =>
    await recoverDurableCaptureResourcesAfterDaemonLock({
      definition: testCaptureDefinition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: { ...recoveryScope, signal },
      acquireControl: async () => ({
        reattach: async () =>
          ({
            status: 'active',
            handle: {
              finish: async () => {
                throw new Error('recovery never finishes a handle');
              },
              forceCleanup,
              [Symbol.asyncDispose]: async () => {},
            },
          }) as const,
        cleanup,
        [Symbol.asyncDispose]: async () => {},
      }),
    });

  await expect(
    recover(canceled.signal, async (signal) => {
      canceled.abort(reason);
      signal?.throwIfAborted();
      return { status: 'cleaned' };
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 0, retained: 1 });
  expect(cleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open', metadata: { phase: 'completing' } },
  });

  await expect(
    recover(new AbortController().signal, async () => ({
      status: 'already-missing',
      cause: 'boot-ended',
    })),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });
  expect(cleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'completed',
      metadata: { cleanupStatus: 'already-missing', endedCause: 'boot-ended' },
    },
  });
});

test('a record settled with a cause no longer states the cleanup an earlier attempt left pending', async () => {
  const context = makeDurableCaptureContext();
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
      metadata: {
        phase: 'cleanup-pending',
        cleanupStatus: 'cleanup-pending',
        cleanupPendingReason: 'ownership-fence-lost',
        cleanupPendingMessage: 'device offline',
      },
    }),
  );

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: testCaptureDefinition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      acquireControl: async () => ({
        reattach: async () =>
          ({ status: 'missing', cause: 'boot-ended', cleanup: { status: 'cleaned' } }) as const,
        cleanup: async () => ({ status: 'cleaned' }) as const,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });
  const record = testCaptureStore.read(context.resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected a decodable record');
  expect(record.envelope).toMatchObject({ lifecycle: 'completed' });
  expect(record.envelope.metadata).toEqual({
    phase: 'completed',
    recoveryStatus: 'already-missing',
    endedCause: 'boot-ended',
    cleanupStatus: 'cleaned',
  });
});

test.each([
  ['stays pending when the owner cannot confirm it', 'cleanup-pending', 'open', 0],
  ['settles once the owner confirms it', 'cleaned', 'completed', 1],
] as const)(
  'a missing answer without proof hands a pending cleanup to the owner, which %s',
  async (_name, cleanupStatus, lifecycle, recovered) => {
    const context = makeDurableCaptureContext();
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
        metadata: {
          phase: 'cleanup-pending',
          cleanupStatus: 'cleanup-pending',
          cleanupPendingReason: 'cleanup-unconfirmed',
        },
      }),
    );
    const cleanup = vi.fn(async () =>
      cleanupStatus === 'cleaned'
        ? ({ status: 'cleaned' } as const)
        : ({ status: 'cleanup-pending', reason: 'cleanup-unconfirmed' } as const),
    );

    await expect(
      recoverDurableCaptureResourcesAfterDaemonLock({
        definition: testCaptureDefinition,
        sessionsDir: context.sessionsDir,
        resolveSessionDir: context.resolveSessionDir,
        scope: recoveryScope,
        acquireControl: async () => ({
          reattach: async () => ({ status: 'missing' }) as const,
          cleanup,
          [Symbol.asyncDispose]: async () => {},
        }),
      }),
    ).resolves.toEqual({ scanned: 1, recovered, retained: 1 - recovered });
    expect(cleanup).toHaveBeenCalledOnce();
    const record = testCaptureStore.read(context.resourcePath);
    if (record.status !== 'decoded') throw new Error('Expected a decodable record');
    expect(record.envelope.lifecycle).toBe(lifecycle);
    expect(record.envelope.metadata?.cleanupStatus).toBe(cleanupStatus);
  },
);

/**
 * A dead owner whose record journals output it never committed (an export finished just before the
 * daemon died) is finished and committed by recovery, never force-cleaned: a later stop serves it.
 * A record with nothing journaled is disposed as before.
 */
test.each([
  { journals: 'output to commit', resumes: true },
  { journals: 'nothing', resumes: false },
])('dead-owner recovery of a record that journals $journals', async ({ resumes }) => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const completion = { outputPath: '/tmp/exported.mp4', completedAt: 7 };
  const finish = vi.fn(
    async () =>
      ({
        status: 'completed',
        result: completion,
        cleanup: { status: 'cleaned' as const },
      }) as const,
  );
  const forceCleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);
  const definition = { ...testCaptureDefinition, resumesBeforeDisposal: () => resumes };

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      acquireControl: async () => ({
        reattach: async () =>
          ({
            status: 'active',
            handle: { finish, forceCleanup, [Symbol.asyncDispose]: async () => {} },
          }) as const,
        cleanup: async () => ({ status: 'cleaned' }) as const,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });

  const record = testCaptureStore.read(context.resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected a decodable record');
  expect(record.envelope.lifecycle).toBe('completed');
  expect(
    testCaptureDefinition.completionFromMetadata?.(record.envelope.metadata, record.envelope),
  ).toEqual(resumes ? completion : undefined);
  expect(readDurableCaptureSettledByRecovery(record.envelope)).toBe(resumes);
  expect(finish).toHaveBeenCalledTimes(resumes ? 1 : 0);
  expect(forceCleanup).toHaveBeenCalledTimes(resumes ? 0 : 1);
});

test('recovery marks the record it commits from an owner that already finished', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const completion = { outputPath: '/tmp/exported.mp4', completedAt: 7 };

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition: testCaptureDefinition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: recoveryScope,
      acquireControl: async () => ({
        reattach: async () =>
          ({ status: 'completed', result: completion, cleanup: { status: 'cleaned' } }) as const,
        cleanup: async () => ({ status: 'cleaned' }) as const,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 1, retained: 0 });

  const record = testCaptureStore.read(context.resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected a decodable record');
  expect(readDurableCaptureSettledByRecovery(record.envelope)).toBe(true);
});

/**
 * A claim's recovery canceled before the journaled output's finish starts writes nothing: the record
 * stays open, so the claim it guards stays held for the next request.
 */
test('a recovery canceled before its journaled finish starts keeps the record open', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context);
  const canceled = new AbortController();
  const finish = vi.fn(
    async () =>
      ({
        status: 'completed',
        result: { outputPath: '/x', completedAt: 1 },
        cleanup: { status: 'cleaned' as const },
      }) as const,
  );
  const definition = {
    ...testCaptureDefinition,
    resumesBeforeDisposal: () => {
      canceled.abort(new Error('request canceled'));
      return true;
    },
  };

  await expect(
    recoverDurableCaptureResourcesAfterDaemonLock({
      definition,
      sessionsDir: context.sessionsDir,
      resolveSessionDir: context.resolveSessionDir,
      scope: { ...recoveryScope, signal: canceled.signal },
      acquireControl: async () => ({
        reattach: async () =>
          ({
            status: 'active',
            handle: {
              finish,
              forceCleanup: async () => ({ status: 'cleaned' }) as const,
              [Symbol.asyncDispose]: async () => {},
            },
          }) as const,
        cleanup: async () => ({ status: 'cleaned' }) as const,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).resolves.toEqual({ scanned: 1, recovered: 0, retained: 1 });
  expect(finish).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open', metadata: { phase: 'active' } },
  });
});
