import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { expect, vi, type Mock } from 'vitest';
import { applicationLifecycleOperationFacts } from '@agent-device/contracts/application-lifecycle-runtime';
import { PendingTransferGuard } from '@agent-device/contracts/async-lifecycle';
import type {
  CleanupOutcome,
  DurableCaptureProgress,
} from '@agent-device/contracts/durable-resource';
import {
  type DeviceBinding,
  type RuntimeOperationUnavailability,
  localRuntimeOwner,
  narrowDeviceBinding,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { ScreenRecordingLiveHandle } from '@agent-device/contracts/screen-recording-runtime';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import { deviceIdentity } from '@agent-device/kernel/device';
import { unavailableDeploymentSnapshotAndShutdownOperationFacts } from '@agent-device/test-kit';
import { createDurableResourceEnvelope } from '@agent-device/capture-kit';
import { makeSessionStore } from '../../../__tests__/support/store-factory.ts';
import { createScreenRecordingAdmissionLedger } from '@agent-device/capture-kit/screen-recording-admission-ledger';
import { screenRecordingResourceStore } from '@agent-device/capture-kit/screen-recording-resource-store';
import type {
  BindDeviceRuntime,
  BindExactDeviceRuntime,
} from '../../../core/request-runtime-binding.ts';
import type { SessionState } from '../../../core/session-state.ts';
import { handleRecordCommand } from '../record-runtime.ts';

type RuntimeOptions = {
  reattachActive?: boolean;
  reattachUnreattachable?: boolean;
  /** The device proved a reboot ended the recorder before any export. */
  reattachEnded?: boolean;
  finishError?: Error;
  /** How many finishes export and then answer that the native removal is still pending. */
  pendingFinishes?: number;
  cleanup?: CleanupOutcome;
  screenRecordingStartFact?: RuntimeOperationUnavailability;
};

export function makeRecordRuntimeHarness(
  prefix: string,
  options: {
    sessionName?: string;
    appBundleId?: string;
    recordOnlySession?: boolean;
    platform?: 'android' | 'apple' | 'linux' | 'vega';
    device?: SessionState['device'];
    runtime?: RuntimeOptions;
    lease?: SessionState['lease'];
    sessionScope?: SessionState['sessionScope'];
  } = {},
) {
  const sessionStore = makeSessionStore(prefix);
  const sessionName = options.sessionName ?? 'recording';
  const session: SessionState = {
    name: sessionName,
    device:
      options.device ??
      (options.platform === 'linux'
        ? { platform: 'linux', id: 'linux', name: 'Linux', kind: 'device', target: 'desktop' }
        : options.platform === 'vega'
          ? { platform: 'vega', id: 'vega', name: 'Vega', kind: 'device', target: 'tv' }
          : options.platform === 'apple'
            ? {
                platform: 'apple',
                appleOs: 'ios',
                id: 'IOS-UDID-1',
                name: 'iPhone 17 Pro',
                kind: 'simulator',
                target: 'mobile',
              }
            : { platform: 'android', id: 'emulator-5554', name: 'Pixel', kind: 'emulator' }),
    ...(options.appBundleId ? { appBundleId: options.appBundleId } : {}),
    ...(options.recordOnlySession ? { recordOnlySession: true } : {}),
    createdAt: 1,
    actions: [],
    lease: options.lease,
    sessionScope: options.sessionScope,
  };
  sessionStore.publish(sessionName, session);
  const runtime = makeRuntime(session, options.runtime);
  const common = {
    sessionName,
    sessionStore,
    bindDevice: runtime.bindDevice,
    bindExactDevice: runtime.bindExactDevice,
    admissionLedger: createScreenRecordingAdmissionLedger(),
    requestScope: testRequestScope(),
    retainDeviceExecutionLock: async () => {},
    throwIfCanceled: () => {},
  };

  return {
    session,
    sessionName,
    sessionStore,
    runtime,
    run: (
      positionals: string[],
      meta?: DaemonRequest['meta'],
      flags?: DaemonRequest['flags'],
      internal?: DaemonRequest['internal'],
      asSessionName: string = sessionName,
    ) =>
      handleRecordCommand({
        platformServices: daemonPlatformServicesFixture(),
        ...common,
        sessionName: asSessionName,
        req: {
          token: 'token',
          session: asSessionName,
          command: 'record',
          positionals,
          flags: flags ?? {},
          internal: { webSession: { name: sessionName }, ...internal },
          ...(meta ? { meta } : {}),
        },
      }),
  };
}

export function expectDecodedCompletedRecording(
  sessionStore: ReturnType<typeof makeSessionStore>,
  sessionName: string,
): void {
  expect(
    screenRecordingResourceStore.read(recordingResourcePath(sessionStore, sessionName)),
  ).toMatchObject({ status: 'decoded', envelope: { lifecycle: 'completed' } });
}

export function recordingResourcePath(
  sessionStore: ReturnType<typeof makeSessionStore>,
  sessionName: string,
): string {
  return screenRecordingResourceStore.resolvePath(sessionStore.resolveSessionDir(sessionName));
}

function makeRuntime(session: SessionState, options: RuntimeOptions = {}) {
  const owner = localRuntimeOwner(session.device.platform);
  let currentOutPath = '';
  let currentClientOutPath: string | undefined;
  const handle = {
    inspect: () => ({
      backend: 'adb screenrecord',
      outPath: currentOutPath,
      ...(currentClientOutPath ? { clientOutPath: currentClientOutPath } : {}),
      startedAt: 1,
      scope: 'app',
      showTouches: true,
      recordOnlySession: false,
      gestureEvents: [],
    }),
    appendGestureEvents: () => {},
    setTouchReferenceFrame: () => {},
    setRunnerSessionId: () => {},
    invalidate: () => {},
    finish: vi.fn(async (_progress?: DurableCaptureProgress) => {
      if (options.finishError) throw options.finishError;
      if (handle.finish.mock.calls.length <= (options.pendingFinishes ?? 0)) {
        return {
          status: 'cleanup-pending' as const,
          reason: 'cleanup-unconfirmed' as const,
          message: 'The recording was exported, but its device file is still there.',
        };
      }
      return {
        status: 'completed' as const,
        result: {
          backend: 'adb screenrecord',
          outPath: currentOutPath,
          ...(currentClientOutPath ? { clientOutPath: currentClientOutPath } : {}),
          startedAt: 1,
          completedAt: 2,
          scope: 'app' as const,
          showTouches: true,
          recordOnlySession: false,
        },
        cleanup: { status: 'cleaned' as const },
      };
    }),
    forceCleanup: vi.fn(async () => options.cleanup ?? { status: 'cleaned' as const }),
    [Symbol.asyncDispose]: async () => {},
  } satisfies ScreenRecordingLiveHandle;
  const start = vi.fn(
    async (input: Parameters<PlatformRuntimeOperations['screenRecordingStart']>[0]) => {
      currentOutPath = input.outputPath;
      currentClientOutPath = input.clientOutputPath;
      return {
        pendingHandle: new PendingTransferGuard(handle),
        envelope: createDurableResourceEnvelope({
          resourceKind: 'screen-recording',
          sessionId: input.sessionId,
          // Same authoritative identity projection the recording transports build their
          // envelopes with, so a fixture manifest carries exactly what a real one would.
          device: deviceIdentity(session.device),
          owner,
          fence: input.fence,
          lifecycle: 'open',
          descriptor: { version: 1, body: { recordingId: 'id' } },
        }),
      };
    },
  );
  const reattach = vi.fn(async () => {
    if (options.reattachActive) return { status: 'active', handle } as const;
    if (options.reattachUnreattachable) {
      return {
        status: 'unreattachable',
        reason: 'transport-not-reattachable',
        message: 'Live recording control cannot be reconstructed',
      } as const;
    }
    return options.reattachEnded
      ? ({ status: 'missing', cause: 'boot-ended', cleanup: { status: 'cleaned' } } as const)
      : ({ status: 'missing' } as const);
  });
  const cleanup = vi.fn(async () => ({ status: 'cleaned' as const }));
  const operations = {
    screenRecordingStart: start,
    screenRecordingReattach: reattach,
    screenRecordingCleanup: cleanup,
  };
  const binding: DeviceBinding<PlatformRuntimeOperations> = {
    device: session.device,
    owner,
    facts: {
      device: {
        family: session.device.platform,
        kind: session.device.kind,
        ...(session.device.target === undefined ? {} : { target: session.device.target }),
        providerMode: 'local',
      },
      operations: {
        appLogInspect: unavailable,
        appLogDoctor: unavailable,
        appLogStart: unavailable,
        appLogReattach: unavailable,
        appLogCleanup: unavailable,
        appState: unavailable,
        networkDump: unavailable,
        screenRecordingStart: options.screenRecordingStartFact ?? { available: true },
        screenRecordingReattach: { available: true },
        screenRecordingCleanup: { available: true },
        ensureReady: unavailable,
        bootTarget: unavailable,
        bootTargetHeadless: unavailable,
        listApps: unavailable,
        ...unavailableDeploymentSnapshotAndShutdownOperationFacts,
        ...applicationLifecycleOperationFacts({
          resolveOpenTarget: unavailable,
          prepareApplicationOpen: unavailable,
          openApplication: unavailable,
          applyRuntimeHints: unavailable,
          clearRuntimeHints: unavailable,
          closeApplication: unavailable,
          finalizeApplicationClose: unavailable,
          prepareAppleRunner: unavailable,
          configureProviderPortReverse: unavailable,
        }),
      },
    },
    operations,
    [Symbol.asyncDispose]: async () => {},
  };
  const bindDevice: BindDeviceRuntime = async (_device, use) => narrowDeviceBinding(binding, use);
  const bindExactDeviceCalls = vi.fn() as Mock;
  const bindExactDevice: BindExactDeviceRuntime = async (device, ownerRef, fence, use, scope) => {
    bindExactDeviceCalls(device, ownerRef, fence, use, scope);
    return narrowDeviceBinding(binding, use);
  };
  return {
    bindDevice,
    bindExactDevice,
    bindExactDeviceCalls,
    handle,
    start,
    reattach,
    cleanup,
    finish: handle.finish,
    forceCleanup: handle.forceCleanup,
  };
}

const unavailable = Object.freeze({
  available: false as const,
  reason: 'owner-capability-missing' as const,
});

function testRequestScope() {
  return {
    signal: new AbortController().signal,
    diagnostics: { emit: () => {} },
    progress: { report: () => {} },
  };
}
