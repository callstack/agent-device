import { expect, test, vi } from 'vitest';
import { createDurableResourceEnvelope } from '../durable-resource-envelope.ts';
import {
  makeDurableCaptureContext,
  testCaptureDefinition,
  testCaptureStore,
  TEST_CAPTURE_KIND,
} from './durable-capture.fixtures.ts';
import { finishRecoveredDurableCapture } from './finish-recovered.ts';

function makeScope() {
  return {
    signal: new AbortController().signal,
    diagnostics: { emit: () => {} },
    progress: { report: () => {} },
  };
}

function writeOpenRecord(
  resourcePath: string,
  context: ReturnType<typeof makeDurableCaptureContext>,
) {
  testCaptureStore.write(
    resourcePath,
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
}

/**
 * Descriptor cleanup is destructive, so terminal admission has to decide before it, not after it ran.
 * This stop read the record while it was open and then acquired recovery authority; a live finish
 * committed the record during that window. The stop may not remove what that finish owns, so it settles
 * without cleaning and keeps its own typed refusal.
 */
test('a recovered stop removes nothing from a record that committed while authority was acquired', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context.resourcePath, context);
  const cleanup = vi.fn(async () => ({ status: 'cleaned' }) as const);

  await expect(
    finishRecoveredDurableCapture(testCaptureDefinition, {
      resourcePath: context.resourcePath,
      scope: makeScope(),
      acquireControl: async () => {
        const record = testCaptureStore.read(context.resourcePath);
        if (record.status !== 'decoded') throw new Error('Expected a decodable record');
        testCaptureStore.write(context.resourcePath, {
          ...record.envelope,
          lifecycle: 'completed',
          metadata: { ...(record.envelope.metadata ?? {}), phase: 'completed' },
        });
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
  ).rejects.toMatchObject({ details: { reason: 'transport-not-reattachable' } });

  expect(cleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(context.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'completed', metadata: { phase: 'completed' } },
  });
});

function missingControl(
  reattached:
    | { status: 'missing' }
    | { status: 'missing'; cause: 'boot-ended'; cleanup: { status: 'cleaned' } },
) {
  return {
    reattach: async () => reattached,
    cleanup: vi.fn(async () => ({ status: 'cleaned' }) as const),
    [Symbol.asyncDispose]: async () => {},
  };
}

test('a recovered stop settles a record only when the device proved its owner ended', async () => {
  const proven = makeDurableCaptureContext();
  writeOpenRecord(proven.resourcePath, proven);
  const provenControl = missingControl({
    status: 'missing',
    cause: 'boot-ended',
    cleanup: { status: 'cleaned' },
  });

  await expect(
    finishRecoveredDurableCapture(testCaptureDefinition, {
      resourcePath: proven.resourcePath,
      scope: makeScope(),
      acquireControl: async () => provenControl,
    }),
  ).resolves.toEqual({ status: 'ended', cause: 'boot-ended' });
  expect(provenControl.cleanup).not.toHaveBeenCalled();
  expect(testCaptureStore.read(proven.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: {
      lifecycle: 'completed',
      metadata: { recoveryStatus: 'already-missing', endedCause: 'boot-ended' },
    },
  });

  const unproven = makeDurableCaptureContext();
  writeOpenRecord(unproven.resourcePath, unproven);
  await expect(
    finishRecoveredDurableCapture(testCaptureDefinition, {
      resourcePath: unproven.resourcePath,
      scope: makeScope(),
      acquireControl: async () => missingControl({ status: 'missing' }),
    }),
  ).rejects.toMatchObject({ details: { reason: 'resource-missing' } });
  expect(testCaptureStore.read(unproven.resourcePath)).toMatchObject({
    status: 'decoded',
    envelope: { lifecycle: 'open' },
  });
});

test('a recovered stop that proves a reboot keeps the export that committed first', async () => {
  const context = makeDurableCaptureContext();
  writeOpenRecord(context.resourcePath, context);
  const completion = { outputPath: '/tmp/first.mp4', completedAt: 2 };

  await expect(
    finishRecoveredDurableCapture(testCaptureDefinition, {
      resourcePath: context.resourcePath,
      scope: makeScope(),
      acquireControl: async () => {
        const record = testCaptureStore.read(context.resourcePath);
        if (record.status !== 'decoded') throw new Error('Expected a decodable record');
        testCaptureStore.write(context.resourcePath, {
          ...record.envelope,
          lifecycle: 'completed',
          metadata: {
            phase: 'completed',
            ...testCaptureDefinition.completionMetadata(completion),
          },
        });
        return missingControl({ status: 'missing', cause: 'boot-ended' });
      },
    }),
  ).resolves.toEqual({ status: 'ended', cause: 'boot-ended' });

  const record = testCaptureStore.read(context.resourcePath);
  if (record.status !== 'decoded') throw new Error('Expected a decodable record');
  expect(
    testCaptureDefinition.completionFromMetadata?.(record.envelope.metadata, record.envelope),
  ).toEqual(completion);
  expect(record.envelope.metadata).not.toHaveProperty('endedCause');
});
