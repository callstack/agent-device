import { makeCaptureSessionBinding, makeCaptureFixtureStore } from './session-binding.fixtures.ts';
import path from 'node:path';
import { vi, type Mock } from 'vitest';
import {
  isConfirmedCleanup,
  type CleanupOutcome,
  type FinishOutcome,
} from '@agent-device/contracts/durable-resource';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createDurableResourceEnvelope } from '../durable-resource-envelope.ts';
import { mkdtempForTestSync } from '../tmp-dir.fixtures.ts';
import type {
  DurableCaptureCleanupOutcome,
  DurableCaptureFailedFinishPolicy,
  DurableCaptureRecordDefinition,
  DurableCaptureSessionResource,
} from './definition.ts';
import { createDurableCaptureResourceStore, type DurableCaptureResourceStore } from './store.ts';

/**
 * A resource kind of its own, not one of the daemon's four. The mechanics are generic over the
 * kind, so exercising them through a kind nothing else stamps keeps these tests from asserting
 * a real domain's naming by accident.
 */
export const TEST_CAPTURE_KIND = 'test-capture';

export type TestCaptureCompletion = Readonly<{ outputPath: string; completedAt: number }>;

/** Where this test kind stores its completion so a later caller of the same record can be answered. */
export const TEST_CAPTURE_COMPLETION_METADATA_KEY = 'completion';

export type TestCaptureHandle = AsyncDisposable &
  Readonly<{
    finish(): Promise<FinishOutcome<TestCaptureCompletion>>;
    forceCleanup(): Promise<CleanupOutcome>;
  }>;

/** The whole session type these mechanics ever see: one slot, and nothing daemon-shaped. */
export type TestCaptureSession = Readonly<{
  name: string;
  capture?: DurableCaptureSessionResource<typeof TEST_CAPTURE_KIND, TestCaptureHandle>;
}>;

export const testCaptureStore = createDurableCaptureResourceStore({
  resourceKind: TEST_CAPTURE_KIND,
  fileName: 'test-capture.resource.json',
  displayName: 'test capture',
});

export function createTestCaptureDefinition(
  store: DurableCaptureResourceStore<typeof TEST_CAPTURE_KIND> = testCaptureStore,
  failedFinishPolicy: DurableCaptureFailedFinishPolicy = 'dispose-on-failed-finish',
): DurableCaptureRecordDefinition<typeof TEST_CAPTURE_KIND, TestCaptureCompletion> {
  return {
    resourceKind: TEST_CAPTURE_KIND,
    displayName: 'test capture',
    store,
    failedFinishPolicy,
    completionMetadata: (completion) => ({
      [TEST_CAPTURE_COMPLETION_METADATA_KEY]: {
        outputPath: completion.outputPath,
        completedAt: completion.completedAt,
      },
    }),
    completionFromMetadata: (metadata) => {
      const stored = metadata?.[TEST_CAPTURE_COMPLETION_METADATA_KEY];
      if (
        typeof stored !== 'object' ||
        stored === null ||
        Array.isArray(stored) ||
        typeof (stored as Record<string, unknown>).outputPath !== 'string' ||
        typeof (stored as Record<string, unknown>).completedAt !== 'number'
      ) {
        return undefined;
      }
      return stored as unknown as TestCaptureCompletion;
    },
    messages: {
      noActive: 'no test capture active',
      cleanupPendingHint: 'Keep the test capture manifest for exact-owner recovery.',
    },
  };
}

export const testCaptureDefinition = createTestCaptureDefinition();

export function makeDurableCaptureContext(
  device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
  },
) {
  const sessionsDir = mkdtempForTestSync('durable-capture-resource-');
  const sessionName = 'session';
  const session: TestCaptureSession = { name: sessionName };
  const resolveSessionDir = (name: string): string => path.join(sessionsDir, name);
  const sessionStore = makeCaptureFixtureStore<TestCaptureSession>(resolveSessionDir);
  sessionStore.set(sessionName, session);
  const reportUndurableCleanup: Mock<
    (device: DeviceInfo, outcome: DurableCaptureCleanupOutcome) => void
  > = vi.fn();
  return {
    reportUndurableCleanup,
    binding: makeCaptureSessionBinding(sessionStore, sessionName, {
      read: (session) => session.capture,
      replace: (session, capture) => ({ ...session, capture }),
    }),
    sessions: sessionStore,
    sessionsDir,
    resolveSessionDir,
    session,
    sessionName,
    sessionStore,
    device,
    owner: localRuntimeOwner(device.platform),
    fence: { token: 'fence', generation: 1 } as const,
    resourcePath: testCaptureStore.resolvePath(resolveSessionDir(sessionName)),
  };
}

export function makeDurableCaptureStartResult(
  context: ReturnType<typeof makeDurableCaptureContext>,
  options: {
    cleanup?: CleanupOutcome;
    cleanupError?: Error;
    finish?: FinishOutcome<TestCaptureCompletion>;
    finishError?: Error;
  } = {},
) {
  const forceCleanup = vi.fn(async () => {
    if (options.cleanupError) throw options.cleanupError;
    return options.cleanup ?? ({ status: 'cleaned' } as const);
  });
  const finish = vi.fn(async () => {
    if (options.finishError) throw options.finishError;
    return (
      options.finish ??
      ({
        status: 'completed',
        result: { outputPath: '/tmp/app.log', completedAt: 2 },
        cleanup: { status: 'cleaned' },
      } as const)
    );
  });
  // The same shape every shipped live handle has: finish and cleanup run once, and disposing an
  // unconfirmed cleanup throws — the signal a failed adoption reports as an unconfirmed cleanup.
  let cleanup: Promise<CleanupOutcome> | undefined;
  let disposal: Promise<void> | undefined;
  const forceCleanupOnce = (): Promise<CleanupOutcome> => (cleanup ??= forceCleanup());
  const handle: TestCaptureHandle = {
    finish,
    forceCleanup: forceCleanupOnce,
    [Symbol.asyncDispose]: async () => {
      disposal ??= forceCleanupOnce().then((outcome) => {
        if (isConfirmedCleanup(outcome)) return;
        throw new Error(outcome.message ?? 'Test capture cleanup could not be confirmed');
      });
      await disposal;
    },
  };
  const envelope = createDurableResourceEnvelope({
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
  });
  return {
    forceCleanup,
    finish,
    handle,
    pendingHandle: new PendingTransferGuard(handle),
    envelope,
  };
}
