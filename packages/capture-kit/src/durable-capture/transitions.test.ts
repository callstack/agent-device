import { expect, test, vi } from 'vitest';
import {
  countDiagnosticEventsByPhase,
  withDiagnosticsScope,
} from '@agent-device/host-kit/diagnostics';
import { adoptStartedDurableCapture } from './adoption.ts';
import {
  createTestCaptureDefinition,
  makeDurableCaptureContext,
  makeDurableCaptureStartResult,
  testCaptureDefinition,
  testCaptureStore,
} from './durable-capture.fixtures.ts';
import { finishLiveDurableCapture } from './transitions.ts';
import { withDurableCaptureResourceFence } from './fence.ts';

test('proof received while waiting for the resource fence prevents native cleanup', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context);
  await adoptStartedDurableCapture(
    testCaptureDefinition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = withDurableCaptureResourceFence({
    store: testCaptureStore,
    resourcePath: context.resourcePath,
    expected: start.envelope.fence,
    onCompleted: () => {},
    run: () => held,
  });
  let confirmed = false;
  const attempt = finishLiveDurableCapture(
    testCaptureDefinition,
    { binding: context.binding, intent: 'disposal', confirmedMissing: () => confirmed },
    context.resourcePath,
  );
  confirmed = true;
  release();
  await holder;
  await expect(attempt).rejects.toMatchObject({
    details: { reason: 'resource-already-completed' },
  });
  expect(start.finish).not.toHaveBeenCalled();
  expect(start.forceCleanup).not.toHaveBeenCalled();
  expect(context.binding.read()).toBeUndefined();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    envelope: { lifecycle: 'completed', metadata: { cleanupStatus: 'already-missing' } },
  });
});

test('finish failure remains primary when cleanup and cleanup-pending persistence both fail', async () => {
  const context = makeDurableCaptureContext();
  const finishError = new Error('finalizer failed');
  const cleanupError = new Error('cleanup failed');
  const persistenceError = new Error('cleanup-pending persistence failed');
  const definition = createTestCaptureDefinition({
    ...testCaptureStore,
    write(resourcePath, envelope) {
      if (envelope.metadata?.phase === 'cleanup-pending') throw persistenceError;
      testCaptureStore.write(resourcePath, envelope);
    },
  });
  const start = makeDurableCaptureStartResult(context, { finishError, cleanupError });
  await adoptStartedDurableCapture(
    definition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  const active = context.sessions.get(context.sessionName);
  if (!active) throw new Error('Expected adopted test capture session');

  await withDiagnosticsScope({ command: 'record' }, async () => {
    await expect(
      finishLiveDurableCapture(
        definition,
        {
          binding: context.binding,
          intent: 'capture',
        },
        context.resourcePath,
      ),
    ).rejects.toBe(finishError);
    expect(countDiagnosticEventsByPhase(['test_capture_finish_cleanup_failed'])).toBe(1);
  });
  expect(start.forceCleanup).toHaveBeenCalledOnce();
  expect(context.sessions.get(context.sessionName)?.capture?.handle).toBe(start.handle);
});

test('an explicit pending finish keeps its record open and runs no compensating cleanup', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context, {
    finish: { status: 'cleanup-pending', reason: 'cleanup-unconfirmed' },
  });
  await adoptStartedDurableCapture(
    testCaptureDefinition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  const active = context.sessions.get(context.sessionName);
  if (!active) throw new Error('Expected adopted test capture session');

  await expect(
    finishLiveDurableCapture(
      testCaptureDefinition,
      {
        binding: context.binding,
        intent: 'capture',
      },
      context.resourcePath,
    ),
  ).rejects.toMatchObject({ details: { reason: 'cleanup-unconfirmed' } });
  // A pending answer is an exported result still owed a removal: a cleanup-only commit would drop it.
  expect(start.forceCleanup).not.toHaveBeenCalled();
  expect(context.sessions.get(context.sessionName)?.capture?.handle).toBe(start.handle);
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open', metadata: { cleanupStatus: 'cleanup-pending' } },
  });
});

/** What a refused stop tells its caller: only a refusal a retry can clear is retriable. */
test.each([
  { reason: 'manual-recovery-required', retriable: false, hint: /^Retrying alone cannot settle/ },
  { reason: 'ownership-fence-lost', retriable: false, hint: 'definition' },
  { reason: 'runner-update-required', retriable: true, hint: /^Update the runner/ },
  { reason: 'cleanup-unconfirmed', retriable: true, hint: 'definition' },
] as const)('a stop refused with $reason is normalized for its caller', async (row) => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context, {
    finish: { status: 'cleanup-pending', reason: row.reason },
  });
  await adoptStartedDurableCapture(
    testCaptureDefinition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );

  const refusal = await finishLiveDurableCapture(
    testCaptureDefinition,
    { binding: context.binding, intent: 'capture' },
    context.resourcePath,
  ).catch((error: unknown) => error);
  expect(refusal).toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      reason: row.reason,
      cleanupStatus: 'cleanup-pending',
      retriable: row.retriable,
      hint:
        row.hint === 'definition'
          ? testCaptureDefinition.messages.cleanupPendingHint
          : expect.stringMatching(row.hint),
    },
  });
});

test('an uncertain finish retains live evidence when compensating cleanup is unconfirmed', async () => {
  const context = makeDurableCaptureContext();
  const finishError = new Error('finalizer failed after native stop');
  const start = makeDurableCaptureStartResult(context, {
    finishError,
    cleanup: { status: 'cleanup-pending', reason: 'cleanup-unconfirmed' },
  });
  await adoptStartedDurableCapture(
    testCaptureDefinition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  const active = context.sessions.get(context.sessionName);
  if (!active) throw new Error('Expected adopted test capture session');

  await withDiagnosticsScope({ command: 'record' }, async () => {
    await expect(
      finishLiveDurableCapture(
        testCaptureDefinition,
        {
          binding: context.binding,
          intent: 'capture',
        },
        context.resourcePath,
      ),
    ).rejects.toBe(finishError);
    expect(countDiagnosticEventsByPhase(['test_capture_finish_cleanup_failed'])).toBe(1);
  });
  expect(start.forceCleanup).toHaveBeenCalledOnce();
  expect(context.sessions.get(context.sessionName)?.capture?.handle).toBe(start.handle);
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'open',
      metadata: { phase: 'cleanup-pending', cleanupPendingReason: 'cleanup-unconfirmed' },
    },
  });
});

test('a preserved finish leaves the record open without disposing what its retry reads back', async () => {
  const context = makeDurableCaptureContext();
  const finishError = new Error('collect failed');
  const definition = createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material');
  const start = makeDurableCaptureStartResult(context, { finishError });
  await adoptStartedDurableCapture(
    definition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  const active = context.sessions.get(context.sessionName);
  if (!active) throw new Error('Expected adopted test capture session');

  await withDiagnosticsScope({ command: 'record' }, async () => {
    await expect(
      finishLiveDurableCapture(
        definition,
        {
          binding: context.binding,
          intent: 'capture',
        },
        context.resourcePath,
      ),
    ).rejects.toBe(finishError);
    expect(countDiagnosticEventsByPhase(['test_capture_finish_evidence_preserved'])).toBe(1);
  });
  expect(start.forceCleanup).not.toHaveBeenCalled();
  expect(context.sessions.get(context.sessionName)?.capture?.handle).toBe(start.handle);
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open', metadata: { phase: 'completing' } },
  });
});

test('a preserved finish that reports uncertainty still leaves the record retryable', async () => {
  const context = makeDurableCaptureContext();
  const definition = createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material');
  const start = makeDurableCaptureStartResult(context, {
    finish: { status: 'cleanup-pending', reason: 'cleanup-unconfirmed' },
  });
  await adoptStartedDurableCapture(
    definition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  const active = context.sessions.get(context.sessionName);
  if (!active) throw new Error('Expected adopted test capture session');

  await expect(
    finishLiveDurableCapture(
      definition,
      {
        binding: context.binding,
        intent: 'capture',
      },
      context.resourcePath,
    ),
  ).rejects.toMatchObject({ details: { reason: 'cleanup-unconfirmed' } });
  expect(start.forceCleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'open',
      metadata: { phase: 'cleanup-pending', cleanupPendingReason: 'cleanup-unconfirmed' },
    },
  });
});

test('a disposal finish disposes a preserving kind’s material too', async () => {
  const context = makeDurableCaptureContext();
  const finishError = new Error('teardown collect failed');
  const definition = createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material');
  const start = makeDurableCaptureStartResult(context, { finishError });
  await adoptStartedDurableCapture(
    definition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  const active = context.sessions.get(context.sessionName);
  if (!active) throw new Error('Expected adopted test capture session');

  await expect(
    finishLiveDurableCapture(
      definition,
      {
        binding: context.binding,
        intent: 'disposal',
      },
      context.resourcePath,
    ),
  ).rejects.toBe(finishError);
  expect(start.forceCleanup).toHaveBeenCalledOnce();
  expect(context.sessions.get(context.sessionName)?.capture).toBeUndefined();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed', metadata: { phase: 'completed' } },
  });
});

test.each(['rebuild', 'retire', 'handle', 'token', 'generation'] as const)(
  'a held finish after %s clears only its matching lifetime, handle and fence',
  async (change) => {
    const context = makeDurableCaptureContext();
    const start = makeDurableCaptureStartResult(context);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      release = resolve;
    });
    start.finish.mockImplementationOnce(async () => {
      enter();
      await resumed;
      return {
        status: 'completed',
        result: { outputPath: '/tmp/capture', completedAt: 2 },
        cleanup: { status: 'cleaned' as const },
      };
    });
    await adoptStartedDurableCapture(
      testCaptureDefinition,
      {
        ...context,
        ...start,
        throwIfCanceled: () => {},
      },
      context.resourcePath,
    );
    const finishing = finishLiveDurableCapture(
      testCaptureDefinition,
      {
        binding: context.binding,
        intent: 'capture',
      },
      context.resourcePath,
    );
    await entered;
    const ref = context.sessionStore.lookup(context.sessionName);
    const active = context.sessionStore.get(context.sessionName)!.capture!;
    if (change === 'retire') {
      context.sessionStore.retire(ref);
      context.sessionStore.set(context.sessionName, { name: 'successor', capture: active });
    } else {
      const fence = {
        ...active.envelope.fence,
        ...(change === 'token' ? { token: 'replacement' } : {}),
        ...(change === 'generation' ? { generation: active.envelope.fence.generation + 1 } : {}),
      };
      context.sessionStore.update(ref, (current) => ({
        ...current,
        name: 'updated',
        capture: {
          ...active,
          handle:
            change === 'handle' ? makeDurableCaptureStartResult(context).handle : active.handle,
          envelope: { ...active.envelope, fence },
        },
      }));
    }
    const before = context.sessionStore.get(context.sessionName)!;
    release();
    await finishing;
    const current = context.sessionStore.get(context.sessionName)!;
    expect(start.finish).toHaveBeenCalledOnce();
    expect(current.name).toBe(change === 'retire' ? 'successor' : 'updated');
    if (change === 'rebuild') expect(current.capture).toBeUndefined();
    else expect(current).toBe(before);
  },
);

test('a finish whose cleanup is pending keeps the record open until a retry confirms it', async () => {
  const context = makeDurableCaptureContext();
  const definition = createTestCaptureDefinition(testCaptureStore, 'preserve-retry-material');
  const start = makeDurableCaptureStartResult(context);
  vi.mocked(start.handle.finish)
    .mockResolvedValueOnce({
      status: 'cleanup-pending',
      reason: 'cleanup-unconfirmed',
      message: 'device still holds the file',
    })
    .mockResolvedValueOnce({
      status: 'completed',
      result: { outputPath: '/tmp/app.log', completedAt: 2 },
      cleanup: { status: 'already-missing' },
    });
  await adoptStartedDurableCapture(
    definition,
    { ...context, ...start, throwIfCanceled: () => {} },
    context.resourcePath,
  );
  const stop = () =>
    finishLiveDurableCapture(
      definition,
      { binding: context.binding, intent: 'capture' },
      context.resourcePath,
    );

  await expect(stop()).rejects.toMatchObject({
    details: { reason: 'cleanup-unconfirmed', cleanupStatus: 'cleanup-pending' },
  });
  expect(start.forceCleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    envelope: {
      lifecycle: 'open',
      metadata: { cleanupStatus: 'cleanup-pending', cleanupPendingReason: 'cleanup-unconfirmed' },
    },
  });

  await expect(stop()).resolves.toMatchObject({ outputPath: '/tmp/app.log' });
  const record = testCaptureStore.read(context.resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected a decodable record');
  expect(record.envelope.lifecycle).toBe('completed');
  expect(record.envelope.metadata).toMatchObject({ cleanupStatus: 'already-missing' });
  expect(record.envelope.metadata).not.toHaveProperty('cleanupPendingReason');
  expect(record.envelope.metadata).not.toHaveProperty('cleanupPendingMessage');
});
