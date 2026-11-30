import {
  type DeviceBinding,
  type RuntimeFacts,
  PLATFORM_RUNTIME_REASONS,
  localRuntimeOwner,
  sameRuntimeOwner,
  unavailableFact,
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
import {
  BACK_INTERACTOR_OPERATIONS,
  backRuntimeOperationFacts,
} from '@agent-device/contracts/back-runtime';
import {
  SYSTEM_BUTTON_INTERACTOR_OPERATIONS,
  systemButtonRuntimeOperationFacts,
} from '@agent-device/contracts/system-button-runtime';
import {
  bindAdmittedLocalInteractorOperations,
  type InteractorOperationDefinition,
} from '@agent-device/contracts/interactor-operation-binding';
import { createUnavailablePlatformRuntimeFacts } from '@agent-device/contracts/platform-runtime-unavailable';
import { TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT } from '@agent-device/contracts/gesture-admission';
import { gestureRuntimeOperationFacts } from '@agent-device/contracts/gesture-runtime';
import {
  TV_REMOTE_INTERACTOR_OPERATIONS,
  tvRemoteRuntimeOperationFacts,
} from '@agent-device/contracts/tv-remote-runtime';
import { tvRemoteButtonsForPlatform } from '@agent-device/contracts/tv-remote';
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
import {
  KEYBOARD_INTERACTOR_OPERATIONS,
  keyboardRuntimeOperationFacts,
} from '@agent-device/contracts/keyboard-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { bindLocalDirectApplicationLifecycle } from '@agent-device/contracts/application-lifecycle-interaction';

const vegaOwner = localRuntimeOwner('vega');
const operationAvailable = Object.freeze({ available: true } as const);

function tvOnly(operation: string) {
  return unavailableFact(
    PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
    `${operation} currently supports only Vega TV devices.`,
  );
}
const unsupportedPlatformLeaf = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
);
const runtimeHintsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Runtime hints are supported only for local iOS-family simulators and Android devices.',
);
const appleRunnerUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Apple runner preparation is supported only for Apple targets.',
);
const providerPortReverseUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Port reverse is supported only by an owning provider runtime.',
);
export function createVegaPlatformRuntime(host: PlatformRuntimeHost): PlatformRuntimeOwner {
  return Object.freeze({
    owner: vegaOwner,
    ownsDevice: (device) => device.platform === 'vega',
    inspectFacts: async (device) => vegaFacts(device),
    bind: async (request) => {
      if (
        request.intent.kind === 'exact-owner' &&
        !sameRuntimeOwner(request.intent.owner, vegaOwner)
      ) {
        throw new AppError('UNSUPPORTED_OPERATION', 'Vega runtime owner identity does not match');
      }
      if (request.device.platform !== 'vega') {
        throw new AppError('UNSUPPORTED_PLATFORM', 'Vega runtime cannot bind this device');
      }
      const facts = vegaFacts(request.device);
      const lifecycle = bindLocalDirectApplicationLifecycle({
        owner: 'Vega',
        openTargetIdentity: 'app-name',
        host: host.localInteractors,
        device: request.device,
        signal: request.scope.signal,
      });
      const local = {
        device: request.device,
        signal: request.scope.signal,
        resolveInteractor: host.localInteractors.resolve,
      };
      return Object.freeze({
        device: request.device,
        owner: vegaOwner,
        facts,
        operations: Object.freeze({
          ...availableApplicationLifecycleOperations(lifecycle, facts.operations),
          ...(facts.operations.captureSnapshot.available ? bindLocalSnapshotInteractor(local) : {}),
          ...(facts.operations.typeText.available ? bindLocalTypeTextInteractor(local) : {}),
          ...bindLocalTouchInteractor({
            ...local,
            facts: facts.operations,
            pause: async (milliseconds) =>
              await host.clock.sleep(milliseconds, request.scope.signal),
          }),
          ...bindAdmittedLocalInteractorOperations({
            ...local,
            operations: VEGA_INTERACTOR_OPERATIONS,
            facts: facts.operations,
          }),
        }),
        [Symbol.asyncDispose]: async () => undefined,
      }) satisfies DeviceBinding<PlatformRuntimeOperations>;
    },
    shutdown: async () => undefined,
  });
}

/** The interactor families Vega admits an operation of: remote navigation and keyboard dismissal. */
const VEGA_INTERACTOR_OPERATIONS: readonly InteractorOperationDefinition<PlatformRuntimeOperations>[] =
  [
    ...BACK_INTERACTOR_OPERATIONS,
    ...KEYBOARD_INTERACTOR_OPERATIONS,
    ...SYSTEM_BUTTON_INTERACTOR_OPERATIONS,
    ...TV_REMOTE_INTERACTOR_OPERATIONS,
  ];

const screenshotUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'screenshot is not supported on Vega OS: the Vega runtime exposes remote navigation only.',
);

const snapshotCustomActionsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Custom accessibility actions are not exposed by the Vega Automation Toolkit.',
);

const focusUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'focus is not supported on Vega OS: the Vega runtime exposes remote navigation only.',
);
const touchUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Only a single tap is supported on Vega OS; use tv-remote to navigate.',
);

const gestureUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'Gestures are not supported on Vega OS: the Vega runtime exposes remote navigation only.',
);
const scrollUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'scroll is not supported on Vega OS: the Vega runtime exposes remote navigation only.',
);
/**
 * The two tiers the retired admission refused BY NAME on a non-Android, non-Apple platform, in its
 * own wording: two-contact synthesis with no hint at all, and target-authored drag by naming the
 * phases an adapter has to preserve.
 */
const multiTouchUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
);
const targetAuthoredDragUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  TARGET_AUTHORED_DRAG_UNSUPPORTED_HINT,
);
// `orientation` and every keyboard action never carried a Vega capability bucket at all; `back`,
// `home`, and `tv-remote` did (the retired `vegaPlugin` closure), gated by the same VVD cell
// their lifecycle open/close already require.
const orientationUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'orientation is not supported on Vega OS.',
);
const keyboardUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'keyboard is not supported on Vega OS.',
);
const alertUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'alert is not supported on Vega OS.',
);
const settingsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'settings is not supported on Vega OS.',
);
const appEventUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'trigger-app-event is not supported on Vega OS.',
);
const systemButtonUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'System buttons other than home are not supported on Vega OS.',
);
const foldUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'fold is not supported on Vega OS.',
);
const telephonyUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'telephony is not supported on Vega OS.',
);
const clipboardUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'clipboard is not supported on Vega OS.',
);
const audioProbeUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  'audio is supported for web browser sessions, macOS sessions, iOS simulators, and Android emulators on macOS hosts',
);

function vegaFacts(device: DeviceInfo): RuntimeFacts<PlatformRuntimeOperations> {
  const isVegaTv =
    device.target === 'tv' && (device.kind === 'emulator' || device.kind === 'device');
  const onTv = (operation: string) => (isVegaTv ? operationAvailable : tvOnly(operation));
  const openTarget = onTv('open');
  const closeTarget = onTv('close');
  const unavailable = createUnavailablePlatformRuntimeFacts(device, vegaOwner, {
    appLog: unsupportedPlatformLeaf,
    network: unsupportedPlatformLeaf,
    screenshot: screenshotUnavailable,
    snapshot: tvOnly('snapshot'),
    viewport: unsupportedPlatformLeaf,
    // Vega exposes remote navigation only; it never carried a `focus` capability bucket.
    focus: focusUnavailable,
    // Vega exposes remote navigation only; `gesture`, `scroll` and `swipe` never carried a vega
    // capability bucket, so no gesture-family cell was ever admitted here.
    gesture: gestureUnavailable,
    scroll: scrollUnavailable,
    typeText: tvOnly('type'),
    touch: unsupportedPlatformLeaf,
    elementText: unsupportedPlatformLeaf,
    back: tvOnly('back'),
    orientation: orientationUnavailable,
    tvRemote: tvOnly('tv-remote'),
    clipboard: clipboardUnavailable,
    systemButton: systemButtonUnavailable,
    fold: foldUnavailable,
    telephony: telephonyUnavailable,
    triggerAppEvent: appEventUnavailable,
    settings: settingsUnavailable,
    readAlert: alertUnavailable,
    awaitAlert: alertUnavailable,
    acceptAlert: alertUnavailable,
    dismissAlert: alertUnavailable,
    keyboard: keyboardUnavailable,
    audioProbeCapture: audioProbeUnavailable,
    audioProbeQuery: audioProbeUnavailable,
    perf: unsupportedPlatformLeaf,
    readiness: unsupportedPlatformLeaf,
    lifecycle: applicationLifecycleOperationFacts({
      resolveOpenTarget: openTarget,
      prepareApplicationOpen: openTarget,
      openApplication: openTarget,
      applyRuntimeHints: runtimeHintsUnavailable,
      clearRuntimeHints: runtimeHintsUnavailable,
      closeApplication: closeTarget,
      finalizeApplicationClose: closeTarget,
      prepareAppleRunner: appleRunnerUnavailable,
      configureProviderPortReverse: providerPortReverseUnavailable,
    }),
  });
  return Object.freeze({
    device: unavailable.device,
    operations: {
      ...unavailable.operations,
      ...backRuntimeOperationFacts({ back: onTv('back') }),
      ...typeTextRuntimeOperationFacts({ type: onTv('type') }),
      ...snapshotRuntimeOperationFacts({
        capture: onTv('snapshot'),
        customActions: snapshotCustomActionsUnavailable,
        withoutActiveApp: onTv('snapshot'),
      }),
      ...touchRuntimeOperationFacts({
        unsupported: touchUnavailable,
        tap: onTv('tap'),
        longPress: touchUnavailable,
        fill: onTv('fill'),
      }),
      ...keyboardRuntimeOperationFacts({
        unsupported: keyboardUnavailable,
        dismiss: onTv('keyboard dismiss'),
      }),
      ...systemButtonRuntimeOperationFacts({
        unsupported: systemButtonUnavailable,
        home: onTv('home'),
      }),
      ...tvRemoteRuntimeOperationFacts({
        tvRemote: onTv('tv-remote'),
        buttonSupport: {
          supported: tvRemoteButtonsForPlatform('vega'),
          unsupported: {
            available: false,
            reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
            hint: 'This TV remote button is not supported on Vega OS.',
          },
        },
      }),
      // Two gesture tiers keep the retired closures' own wording instead of this owner's generic
      // one; the rest had no retired closure and now refuse at admission rather than inside the
      // Vega interactor.
      ...gestureRuntimeOperationFacts({
        unsupported: gestureUnavailable,
        multiTouch: multiTouchUnavailable,
        targetAuthoredDrag: targetAuthoredDragUnavailable,
      }),
    },
  });
}
