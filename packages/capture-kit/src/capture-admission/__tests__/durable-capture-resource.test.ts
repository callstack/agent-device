import { expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  createTestCaptureResource,
  makeDurableCaptureContext,
  makeDurableCaptureStartResult,
  testCaptureResource,
  testCaptureStore,
} from './durable-capture-resource.fixtures.ts';

test('one coordinator exposes the typed manifest and all lifecycle entrypoints', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context);

  await testCaptureResource.adoptStarted({
    ...context,
    ...start,
    throwIfCanceled: () => {},
  });
  const active = context.sessionStore.get(context.sessionName);
  expect(active?.appLog?.handle).toBe(start.handle);
  if (!active) throw new Error('Expected adopted test capture session');

  await expect(
    testCaptureResource.finishLive({
      intent: 'capture',
      binding: context.binding,
    }),
  ).resolves.toMatchObject({ outputPath: '/tmp/app.log', completedAt: 2 });
  expect(context.sessionStore.get(context.sessionName)?.appLog).toBeUndefined();
});

test('explicit recovery finishes through caller-supplied exact-owner authority', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context);
  testCaptureStore.write(context.resourcePath, start.envelope);
  const disposeControl = vi.fn(async () => {});

  await expect(
    testCaptureResource.finishRecovered({
      resourcePath: context.resourcePath,
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
      acquireControl: async () => ({
        reattach: async () => ({ status: 'active', handle: start.handle }),
        cleanup: async () => ({ status: 'cleaned' }),
        [Symbol.asyncDispose]: disposeControl,
      }),
    }),
  ).resolves.toMatchObject({ outputPath: '/tmp/app.log', completedAt: 2 });

  expect(start.finish).toHaveBeenCalledOnce();
  expect(disposeControl).toHaveBeenCalledOnce();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed', metadata: { phase: 'completed' } },
  });
});

test('explicit recovery never converts missing authority into a replacement start', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context);
  testCaptureStore.write(context.resourcePath, start.envelope);

  await expect(
    testCaptureResource.finishRecovered({
      resourcePath: context.resourcePath,
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
      acquireControl: async () => ({
        reattach: async () => ({ status: 'missing' }),
        cleanup: async () => ({ status: 'already-missing' }),
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'resource-missing' },
  });
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open' },
  });
});

/**
 * A user stop never disposes of what it could not reattach, even when a dead owner's recovery would
 * be allowed to: the record and the native evidence stay for a retry.
 */
test('a recovered stop keeps a cleanup-safe unreattachable record and its evidence', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context);
  testCaptureStore.write(context.resourcePath, start.envelope);
  const cleanup = vi.fn(async () => ({ status: 'cleaned' as const }));

  await expect(
    testCaptureResource.finishRecovered({
      resourcePath: context.resourcePath,
      scope: testScope(),
      acquireControl: async () => ({
        reattach: async () => ({
          status: 'unreattachable',
          reason: 'transport-not-reattachable',
        }),
        cleanup,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'transport-not-reattachable' },
  });
  expect(cleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open' },
  });
});

test('explicit recovery retains ownership-fence failures without attempting cleanup', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context);
  testCaptureStore.write(context.resourcePath, start.envelope);
  const cleanup = vi.fn(async () => ({ status: 'cleaned' as const }));

  await expect(
    testCaptureResource.finishRecovered({
      resourcePath: context.resourcePath,
      scope: testScope(),
      acquireControl: async () => ({
        reattach: async () => ({
          status: 'unreattachable',
          reason: 'ownership-fence-lost',
        }),
        cleanup,
        [Symbol.asyncDispose]: async () => {},
      }),
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'ownership-fence-lost' },
  });
  expect(cleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open' },
  });
});

test('a confirmed failed-adoption cleanup lifts an earlier block on the device', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context);
  const cancellation = new AppError('CANCELED', 'request canceled');
  context.admissionLedger.blockUndurableCleanup(context.device, 'an earlier unconfirmed cleanup');
  expect(() => context.admissionLedger.assertStartAllowed(context.device)).toThrow(/process-local/);

  await expect(
    testCaptureResource.adoptStarted({
      ...context,
      ...start,
      throwIfCanceled: () => {
        throw cancellation;
      },
    }),
  ).rejects.toBe(cancellation);
  expect(() => context.admissionLedger.assertStartAllowed(context.device)).not.toThrow();
});

test('an unconfirmed failed-adoption cleanup blocks a replacement start in this process', async () => {
  const context = makeDurableCaptureContext();
  const start = makeDurableCaptureStartResult(context, {
    cleanup: { status: 'cleanup-pending', reason: 'cleanup-unconfirmed' },
  });
  const primary = new AppError('CANCELED', 'request canceled');
  let writesFail = false;
  const resource = createTestCaptureResource({
    ...testCaptureStore,
    write: (resourcePath, envelope) => {
      if (writesFail) throw Object.assign(new Error('test write denied'), { code: 'EACCES' });
      testCaptureStore.write(resourcePath, envelope);
    },
  });

  await expect(
    resource.adoptStarted({
      ...context,
      ...start,
      throwIfCanceled: () => {
        writesFail = true;
        throw primary;
      },
    }),
  ).rejects.toBe(primary);

  expect(() => context.admissionLedger.assertStartAllowed(context.device)).toThrow(/process-local/);
});

function testScope() {
  return {
    signal: new AbortController().signal,
    diagnostics: { emit: () => {} },
    progress: { report: () => {} },
  };
}
