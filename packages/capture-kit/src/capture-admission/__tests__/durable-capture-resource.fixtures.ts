import { makeCaptureSessionBinding } from '../../durable-capture/session-binding.fixtures.ts';
import { vi } from 'vitest';
import type { AppLogCompletion, AppLogLiveHandle } from '@agent-device/contracts/app-log-runtime';
import type { CleanupOutcome, FinishOutcome } from '@agent-device/contracts/durable-resource';
import { localRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createAppLogLiveHandle } from '../../app-log-live-handle.ts';
import { createAppLogStartResult } from '../../app-log-runtime.ts';
import { createDurableResourceEnvelope } from '../../durable-resource-envelope.ts';
import {
  createDurableCaptureResourceStore,
  type DurableCaptureResourceStore,
  type DurableCaptureSessionResource,
} from '../../durable-capture/index.ts';
import { createDurableCaptureAdmissionLedger } from '../durable-capture-admission-ledger.ts';
import { createDurableCaptureResource } from '../durable-capture-resource.ts';
import { makeCaptureAdmissionSessionStore } from './session-store.fixtures.ts';

/** The session record these tests hand the coordinator: the one slot it replaces, plus its twin. */
export type TestCaptureSession = Readonly<{
  appLog?: DurableCaptureSessionResource<'app-log', AppLogLiveHandle>;
  appLogFailure?: unknown;
}>;

export const testCaptureStore = createDurableCaptureResourceStore({
  resourceKind: 'app-log',
  fileName: 'test-capture.resource.json',
  displayName: 'test capture',
});

export function createTestCaptureResource(
  store: DurableCaptureResourceStore<'app-log'> = testCaptureStore,
) {
  return createDurableCaptureResource<'app-log', AppLogLiveHandle, AppLogCompletion>({
    resourceKind: 'app-log',
    displayName: 'test capture',
    store,
    completionMetadata: (completion) => ({
      outputPath: completion.outputPath,
      completedAt: completion.completedAt,
    }),
    failedFinishPolicy: 'dispose-on-failed-finish',
    messages: {
      noActive: 'no test capture active',
      cleanupPendingHint: 'Keep the test capture manifest for exact-owner recovery.',
    },
  });
}

export const testCaptureResource = createTestCaptureResource();

export function makeDurableCaptureContext(
  device: DeviceInfo = {
    platform: 'android',
    id: 'emulator-5554',
    name: 'Pixel',
    kind: 'emulator',
  },
) {
  const sessionStore = makeCaptureAdmissionSessionStore<TestCaptureSession>(
    'durable-capture-resource-',
  );
  const sessionName = 'session';
  const session: TestCaptureSession = {};
  sessionStore.set(sessionName, session);
  return {
    binding: makeCaptureSessionBinding(sessionStore, sessionName, {
      read: (session) => session.appLog,
      replace: (session, appLog) => ({ ...session, appLog, appLogFailure: undefined }),
    }),
    admissionLedger: createDurableCaptureAdmissionLedger({ displayName: 'test capture' }),
    sessionName,
    sessionStore,
    device,
    owner: localRuntimeOwner(device.platform),
    fence: { token: 'fence', generation: 1 } as const,
    resourcePath: testCaptureStore.resolvePath(sessionStore.resolveSessionDir(sessionName)),
  };
}

export function makeDurableCaptureStartResult(
  context: ReturnType<typeof makeDurableCaptureContext>,
  options: {
    cleanup?: CleanupOutcome;
    cleanupError?: Error;
    finish?: FinishOutcome<AppLogCompletion>;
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
        result: { backend: 'android', outputPath: '/tmp/app.log', completedAt: 2 },
        cleanup: { status: 'cleaned' },
      } as const)
    );
  });
  const handle = createAppLogLiveHandle({
    inspect: () => ({ backend: 'android', state: 'active', startedAt: 1 }),
    finish,
    forceCleanup,
  });
  const envelope = createDurableResourceEnvelope({
    resourceKind: 'app-log',
    sessionId: context.sessionName,
    device: {
      id: context.device.id,
      family: context.device.platform,
      ...(context.device.appleOs === undefined ? {} : { appleOs: context.device.appleOs }),
      kind: context.device.kind,
      ...(context.device.target === undefined ? {} : { target: context.device.target }),
      ...(context.device.iosPhysicalDeviceBackend === undefined
        ? {}
        : { iosPhysicalDeviceBackend: context.device.iosPhysicalDeviceBackend }),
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
    ...createAppLogStartResult(handle, envelope),
  };
}
