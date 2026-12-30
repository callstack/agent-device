import {
  type DeviceBinding,
  type RuntimeFacts,
  type RuntimeOperationFact,
  localRuntimeOwner,
  sameRuntimeOwner,
  unavailableFact,
  whenAdmitted,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { elementTextRuntimeOperationFacts } from '@agent-device/contracts/element-text-runtime';
import {
  bindLocalFocusInteractor,
  focusRuntimeOperationFacts,
} from '@agent-device/contracts/focus-runtime';
import { TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT } from '@agent-device/contracts/gesture-admission';
import { gestureRuntimeOperationFacts } from '@agent-device/contracts/gesture-runtime';
import {
  bindLocalScrollInteractor,
  scrollRuntimeOperationFacts,
} from '@agent-device/contracts/scroll-runtime';
import {
  bindLocalScreenshotInteractor,
  screenshotRuntimeOperationFacts,
  defaultCaptureOnly,
} from '@agent-device/contracts/screenshot-runtime';
import { selectorObservationRuntimeOperationFacts } from '@agent-device/contracts/selector-observation-runtime';
import {
  bindLocalSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import {
  bindLocalTypeTextInteractor,
  typeTextRuntimeOperationFacts,
} from '@agent-device/contracts/type-text-runtime';
import {
  bindLocalTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import { viewportRuntimeOperationFacts } from '@agent-device/contracts/viewport-runtime';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import { orientationRuntimeOperationFacts } from '@agent-device/contracts/orientation-runtime';
import { tvRemoteRuntimeOperationFacts } from '@agent-device/contracts/tv-remote-runtime';
import { alertRuntimeOperationFacts } from '@agent-device/contracts/alert-runtime';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
import { voiceOverRuntimeOperationFacts } from '@agent-device/contracts/voiceover-runtime';
import {
  audioProbeRuntimeOperationFacts,
  microphoneUnsupportedOnPlatform,
  type AudioProbeQueryInput,
} from '@agent-device/contracts/audio-probe-runtime';
import { perfRuntimeOperationFacts } from '@agent-device/contracts/perf-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { Interactor } from '@agent-device/contracts/interactor-types';
import { bindWebScreenRecordingRuntime } from './recording/runtime.ts';
import { bindLocalDirectApplicationLifecycle } from '@agent-device/contracts/application-lifecycle-interaction';

const owner = localRuntimeOwner('web');
const available = Object.freeze({ available: true } as const);
const elementTextUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Web targets read element text from the captured tree only.',
);
const appLogUnavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason);
const recordingUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
  'record is not supported by this web provider',
);
const snapshotCustomActionsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Re-run without --actions, or target an iOS simulator or a physical iPhone or iPad.',
);
const readinessUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
);
const appsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'apps is not supported on web targets.',
);
const appStateUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
);
// `back`, `home`, `orientation`, `tv-remote`, and every keyboard action never carried a web
// capability bucket (the retired `WEB_SUPPORTED_COMMANDS` overlay never listed them), so all are
// unavailable unconditionally.
const navigationUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
);
const prepareUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Apple runner preparation is supported only for Apple targets.',
);
const nativeRefUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
);
/**
 * The web click affordance is one immediate pointer press, which is everything `press` needs for a
 * repeated `--count` series. Timed actions are a policy this owner declines rather than a missing
 * primitive: the browser could compose a raw pointer down/up pair around a wait and does not, so the
 * cell denies the hold rather than borrowing the tap cell that admits the series. The fused
 * double-click is declined one level down, by the interactor member the browser never supplies.
 */
const holdUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'A web click is one immediate pointer press; the browser backend has no timed hold.',
);
const audioCaptureUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'audio on web sessions is the stateless page probe; host capture is a macOS-host operation.',
);

function webOptionalOperationFact(operation: unknown, browserDevice: RuntimeOperationFact) {
  return typeof operation === 'function' ? browserDevice : nativeRefUnavailable;
}

function webAvailableFact(condition: boolean, unavailable: RuntimeOperationFact) {
  return condition ? available : unavailable;
}

/** `gesture` and `swipe` never carried a web capability bucket; the browser drives no synthesis. */
const gestureUnavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason);
const targetAuthoredDragUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT,
);
const openTargetKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'open is supported only for web browser devices.',
);
const closeTargetKindUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'close is supported only for web browser devices.',
);
const portReverseUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Port reverse is supported only by an owning provider runtime.',
);

function webLifecycleFacts(device: DeviceInfo) {
  const openTarget = webOpenTargetFact(device);
  const closeTarget = webCloseTargetFact(device);
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: openTarget,
    prepareApplicationOpen: openTarget,
    openApplication: openTarget,
    applyRuntimeHints: readinessUnavailable,
    clearRuntimeHints: readinessUnavailable,
    closeApplication: closeTarget,
    finalizeApplicationClose: closeTarget,
    prepareAppleRunner: prepareUnavailable,
    configureProviderPortReverse: portReverseUnavailable,
  });
}

function webOpenTargetFact(device: DeviceInfo) {
  return device.kind === 'device' ? available : openTargetKindUnavailable;
}

function webCloseTargetFact(device: DeviceInfo) {
  return device.kind === 'device' ? available : closeTargetKindUnavailable;
}

export function createWebPlatformRuntime(host: PlatformRuntimeHost): PlatformRuntimeOwner {
  const inspectFacts = async (device: DeviceInfo) => {
    const transport = await host.networkTransports.resolve(device);
    const recording = await bindWebScreenRecordingRuntime({
      host,
      device,
      owner,
      signal: new AbortController().signal,
    });
    const interactor =
      device.kind === 'device' ? await host.localInteractors.resolve(device, {}) : undefined;
    return webRuntimeFacts(device, transport, recording.available, interactor);
  };
  return Object.freeze({
    owner,
    ownsDevice: (device) => device.platform === 'web',
    inspectFacts,
    bind: async (request) => {
      if (request.intent.kind === 'exact-owner' && !sameRuntimeOwner(request.intent.owner, owner)) {
        throw new AppError('UNSUPPORTED_OPERATION', 'Web runtime owner identity does not match');
      }
      if (request.device.platform !== 'web') {
        throw new AppError(
          'UNSUPPORTED_PLATFORM',
          `Web runtime owner cannot bind ${request.device.platform}`,
        );
      }
      const transport = await host.networkTransports.resolve(request.device);
      const recording = await bindWebScreenRecordingRuntime({
        host,
        device: request.device,
        owner,
        signal: request.scope.signal,
      });
      const interactor =
        request.device.kind === 'device'
          ? await host.localInteractors.resolve(request.device, { signal: request.scope.signal })
          : undefined;
      return bindWebRuntime(
        host,
        request.device,
        request.scope.signal,
        transport,
        recording,
        webRuntimeFacts(request.device, transport, recording.available, interactor),
      );
    },
    shutdown: async () => undefined,
  });
}

function bindWebRuntime(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  signal: AbortSignal,
  transport: Awaited<ReturnType<PlatformRuntimeHost['networkTransports']['resolve']>>,
  recording: Awaited<ReturnType<typeof bindWebScreenRecordingRuntime>>,
  facts: RuntimeFacts<PlatformRuntimeOperations>,
): DeviceBinding<PlatformRuntimeOperations> {
  const dump = transport.dump;
  const operations: DeviceBinding<PlatformRuntimeOperations>['operations'] = {
    ...(dump
      ? {
          networkDump: async (input) => {
            const result = await dump(
              { maxEntries: input.maxEntries, include: input.include },
              signal,
            );
            return Object.freeze({ source: 'provider' as const, ...result });
          },
        }
      : {}),
    ...recording.operations,
    ...(facts.operations.captureSnapshot.available
      ? bindLocalSnapshotInteractor({
          device,
          signal,
          resolveInteractor: host.localInteractors.resolve,
        })
      : {}),
    ...(facts.operations.captureScreenshot.available
      ? bindLocalScreenshotInteractor({
          device,
          signal,
          resolveInteractor: host.localInteractors.resolve,
          captureCapabilities: defaultCaptureOnly('a web target captures through its browser'),
        })
      : {}),
    ...(facts.operations.focusPoint.available
      ? bindLocalFocusInteractor({
          device,
          signal,
          resolveInteractor: host.localInteractors.resolve,
        })
      : {}),
    ...(facts.operations.typeText.available
      ? bindLocalTypeTextInteractor({
          device,
          signal,
          resolveInteractor: host.localInteractors.resolve,
        })
      : {}),
    ...whenAdmitted(facts.operations.tapPoint, () =>
      bindLocalTouchInteractor({
        device,
        signal,
        resolveInteractor: host.localInteractors.resolve,
        facts: facts.operations,
        pause: async (milliseconds) => await host.clock.sleep(milliseconds, signal),
      }),
    ),
    ...(facts.operations.scrollDirection.available
      ? bindLocalScrollInteractor({
          device,
          signal,
          resolveInteractor: host.localInteractors.resolve,
        })
      : {}),
    ...(facts.operations.setViewport.available
      ? {
          setViewport: async (input) => {
            signal.throwIfAborted();
            const interactor = await host.localInteractors.resolve(device, { signal });
            if (!interactor.setViewport) {
              throw new AppError(
                'UNSUPPORTED_OPERATION',
                'viewport is not supported by the bound web interactor',
              );
            }
            await interactor.setViewport(input.width, input.height);
            signal.throwIfAborted();
          },
        }
      : {}),
    ...whenAdmitted(facts.operations.audioProbeQuery, () => ({
      audioProbeQuery: async (input: AudioProbeQueryInput) => {
        const transport = await host.audioProbe.web.resolve(device);
        if (transport === undefined) {
          throw new AppError(
            'UNSUPPORTED_OPERATION',
            'audio is not supported by this web provider',
          );
        }
        return await transport.probe(input);
      },
    })),
    ...availableApplicationLifecycleOperations(
      bindLocalDirectApplicationLifecycle({
        owner: 'web',
        openTargetIdentity: 'app-name',
        host: host.localInteractors,
        device,
        signal,
      }),
      facts.operations,
    ),
  };
  return Object.freeze({
    device,
    owner,
    facts,
    operations: Object.freeze(operations),
    [Symbol.asyncDispose]: async () => undefined,
  });
}

function webRuntimeFacts(
  device: DeviceInfo,
  transport: Awaited<ReturnType<PlatformRuntimeHost['networkTransports']['resolve']>>,
  recordingAvailable: boolean,
  interactor: Interactor | undefined,
): RuntimeFacts<PlatformRuntimeOperations> {
  const networkUnavailable = unavailableFact(
    PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
    'network is not supported by this web provider',
  );
  // One browser-device cell, read by every operation this runtime binds through the interactor.
  const browserDevice = webAvailableFact(device.kind === 'device', openTargetKindUnavailable);
  return Object.freeze({
    device: {
      family: 'web',
      kind: device.kind,
      ...(device.target === undefined ? {} : { target: device.target }),
      providerMode: transport.mode,
    },
    operations: {
      appLogInspect: appLogUnavailable,
      appLogDoctor: appLogUnavailable,
      appLogStart: appLogUnavailable,
      appLogReattach: appLogUnavailable,
      appLogCleanup: appLogUnavailable,
      appState: appStateUnavailable,
      networkDump: webAvailableFact(Boolean(transport.dump), networkUnavailable),
      screenRecordingStart: webAvailableFact(recordingAvailable, recordingUnavailable),
      screenRecordingReattach: webAvailableFact(recordingAvailable, recordingUnavailable),
      screenRecordingCleanup: webAvailableFact(recordingAvailable, recordingUnavailable),
      accessibilityAudit: unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason),
      ...snapshotRuntimeOperationFacts({
        capture: browserDevice,
        customActions: snapshotCustomActionsUnavailable,
        withoutActiveApp: browserDevice,
      }),
      // No native text reading: every text wait on this owner polls the canonical tree. No live
      // selector read either: the off-screen guard refuses on the capture's verdict unchanged.
      ...selectorObservationRuntimeOperationFacts({
        findText: openTargetKindUnavailable,
        querySelector: openTargetKindUnavailable,
      }),
      ...screenshotRuntimeOperationFacts({ capture: browserDevice }),
      ...focusRuntimeOperationFacts({ focus: browserDevice }),
      // Text entry shares focus's cell: the browser device is the only web cell with an
      // interactor to drive (parity with the retired `type` overlay membership).
      ...typeTextRuntimeOperationFacts({ type: browserDevice }),
      ...touchRuntimeOperationFacts({
        unsupported: readinessUnavailable,
        tap: browserDevice,
        tapRef: webOptionalOperationFact(interactor?.tapRef, browserDevice),
        longPress: holdUnavailable,
        hover: webOptionalOperationFact(interactor?.hover, browserDevice),
        hoverRef: webOptionalOperationFact(interactor?.hoverRef, browserDevice),
        fill: browserDevice,
        fillRef: webOptionalOperationFact(interactor?.fillRef, browserDevice),
      }),
      // `scroll` is the one gesture-family command the web overlay admitted
      // (`WEB_INTERACTION_COMMANDS`), so it shares focus's `{ device: true }` cell. `gesture` and
      // `swipe` never carried a web bucket, and the retired admission refused `platform === 'web'`
      // outright. Drag is the exception it checked FIRST, by naming the phases an adapter needs.
      ...scrollRuntimeOperationFacts({ scroll: browserDevice }),
      ...gestureRuntimeOperationFacts({
        unsupported: gestureUnavailable,
        targetAuthoredDrag: targetAuthoredDragUnavailable,
      }),
      ...viewportRuntimeOperationFacts({ setViewport: browserDevice }),
      // The web backend has no point-addressed read: `get` answers from the captured DOM tree,
      // which is what the legacy dispatch already did once its Apple-runner attempt failed.
      ...elementTextRuntimeOperationFacts({ readTextAtPoint: elementTextUnavailable }),
      ...backRuntimeOperationFacts({ back: navigationUnavailable }),
      ...orientationRuntimeOperationFacts({ orientation: navigationUnavailable }),
      ...tvRemoteRuntimeOperationFacts({ tvRemote: navigationUnavailable }),
      ...voiceOverRuntimeOperationFacts(navigationUnavailable),
      ...keyboardRuntimeOperationFacts({ unsupported: navigationUnavailable }),
      // The web backend never carried a `clipboard` capability bucket (`WEB_QUERY_COMMANDS`
      // lists `audio` alone), so no clipboard cell was ever admitted here.
      ...clipboardRuntimeOperationFacts({ unsupported: navigationUnavailable }),
      // Parity with the retired `WEB_QUERY_COMMANDS` graft, which admitted `audio` on every web
      // device; the provider that carries no probe transport still refuses at execution.
      ...audioProbeRuntimeOperationFacts({
        microphone: microphoneUnsupportedOnPlatform,
        capture: audioCaptureUnavailable,
        query: available,
      }),
      ...perfRuntimeOperationFacts({
        frames: navigationUnavailable,
        memorySample: navigationUnavailable,
        memorySnapshot: navigationUnavailable,
        nativeCapture: navigationUnavailable,
        profileReport: navigationUnavailable,
      }),
      ...systemButtonRuntimeOperationFacts({ unsupported: navigationUnavailable }),
      setFoldPose: navigationUnavailable,
      sendTelephonyEvent: navigationUnavailable,
      pullDebugCrashes: unavailableFact(
        PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
        'debug crashes targets physical iOS devices.',
      ),
      ...appEventRuntimeOperationFacts({ triggerAppEvent: navigationUnavailable }),
      ...settingsRuntimeOperationFacts({
        target: navigationUnavailable,
        unsupported: navigationUnavailable,
        write: {},
      }),
      ...alertRuntimeOperationFacts({
        read: navigationUnavailable,
        wait: navigationUnavailable,
        accept: navigationUnavailable,
        dismiss: navigationUnavailable,
      }),
      ensureReady: readinessUnavailable,
      bootTarget: readinessUnavailable,
      bootTargetHeadless: readinessUnavailable,
      listApps: appsUnavailable,
      deployApp: readinessUnavailable,
      materializeAppSource: readinessUnavailable,
      deployMaterializedApp: readinessUnavailable,
      sendPushNotification: readinessUnavailable,
      pullAppGroupFile: readinessUnavailable,
      uninstallApp: readinessUnavailable,
      shutdownTarget: readinessUnavailable,
      ...webLifecycleFacts(device),
    },
  });
}
