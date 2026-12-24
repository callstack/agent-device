import { setTimeout as sleep } from 'node:timers/promises';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import {
  bindProviderFocusInteractor,
  focusRuntimeOperationFacts,
} from '@agent-device/contracts/focus-runtime';
import {
  bindProviderGestureInteractor,
  gestureRuntimeOperationFacts,
} from '@agent-device/contracts/gesture-runtime';
import {
  bindProviderScrollInteractor,
  scrollRuntimeOperationFacts,
} from '@agent-device/contracts/scroll-runtime';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { alertRuntimeOperationFacts } from '@agent-device/contracts/alert-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
import { voiceOverRuntimeOperationFacts } from '@agent-device/contracts/voiceover-runtime';
import { orientationRuntimeOperationFacts } from '@agent-device/contracts/orientation-runtime';
import { tvRemoteRuntimeOperationFacts } from '@agent-device/contracts/tv-remote-runtime';
import {
  bindProviderTypeTextInteractor,
  typeTextRuntimeOperationFacts,
} from '@agent-device/contracts/type-text-runtime';
import {
  bindProviderTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import { bindProviderScreenshotInteractor } from '@agent-device/contracts/screenshot-runtime';
import {
  bindProviderSnapshotInteractor,
  type SnapshotRuntimePresenter,
} from '@agent-device/contracts/snapshot-runtime';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import {
  type RuntimeOperationUnavailability,
  unavailableFact,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { revylCaptureCapabilities } from './interaction-support.ts';

export const available = Object.freeze({ available: true } as const);

/**
 * Revyl's text entry takes the field's coordinates, and no action injects text into whatever the
 * platform currently focuses. `fill` names a field, so it rides `/input`; `type` has nothing to
 * ride and is refused rather than sent to a point the caller never named.
 */
const typeTextUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl enters text at a point; run fill <field> "text" instead of type.',
);
/**
 * The worker's one gesture action is a single-finger `/drag`, so a plan with a second contact or a
 * held contact has no action to send it to.
 */
const gestureUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl performs a one-finger fling or pan as one timed drag; it has no multi-touch or held-drag action.',
);
/**
 * Revyl's `/key` action accepts ENTER and BACKSPACE: one key rather than a keyboard surface. It
 * reports no visibility to echo and dismisses nothing, and a result that claimed either would name
 * the wrong platform, so the family is refused. Text entry rides `fill`.
 */
const keyboardUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose keyboard status, dismissal, or a return-key press.',
);
/** Neither platform carries a pasteboard action. */
const clipboardUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not expose the pasteboard.',
);
/** Revyl's `/set_orientation` locks a rotation; no action hands rotation back to the sensor. */
const orientationUnlockUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl sets an orientation but cannot hand rotation back to the sensor.',
);
/** Revyl's worker answers `/back` only on Android: iOS has no system back button to press. */
const iosBackUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  "Revyl has a back button only on Android; on iOS, click the app's own back control.",
);
/** `/go_home` is the only system button the worker answers. */
const systemButtonUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl exposes the home button only.',
);
/**
 * The worker has no action for Wi-Fi, mobile data, Bluetooth, animations, text size, or biometrics,
 * and refuses airplane mode on the devices it rents.
 */
const settingUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl sets appearance, location, permissions, and app state; it does not expose this setting.',
);
/** `/clear_keychain` resets a simulator keychain, and an Android emulator has none. */
const keychainUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'reset-keychain resets an iOS simulator keychain; an Android emulator has none.',
);
/** Revyl's worker has no push action, so a push and an app event refuse with one reason. */
export const REVYL_PUSH_UNAVAILABLE = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl does not deliver a push notification to a session.',
);
const alertUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Revyl has no alert surface of its own; a system alert appears in the snapshot tree.',
);
/**
 * Revyl rents phones and tablets. `tv-remote` presses keys only a TV target receives, and the
 * devices carry no receiver, so the cell refuses the target kind rather than the provider mode.
 */
const tvRemoteUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  'tv-remote is supported only on Android TV targets; Revyl rents phones and tablets.',
);
/**
 * The refusal every cell reports when the device's session is gone. The owner's `inspectFacts` also
 * reports it for a device this runtime owns but has no live session for.
 */
export const liveSessionUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
  'Revyl requires a matching live provider session for this device.',
);
export const REVYL_FOLD_UNAVAILABLE = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'fold runs a HID helper inside a foldable iPhone simulator on the daemon host; a Revyl session has no such simulator.',
);
export const REVYL_TELEPHONY_UNAVAILABLE = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  "telephony sends calls and SMS to an Android emulator's console through local adb; agent-device does not route it through a Revyl session.",
);

/**
 * The interactor-backed interaction cells a live Revyl session serves. Everything available here
 * except the display density rides the session's device-proxy actions and a live session always has
 * them, so the cells are available together. The display density comes from the device session, on
 * Android only.
 */
export function revylInteractionOperationFacts(
  device: Pick<DeviceInfo, 'platform'>,
  liveSession?: RuntimeOperationUnavailability,
) {
  const cell = liveSession ?? available;
  return Object.freeze({
    ...focusRuntimeOperationFacts({ focus: cell }),
    ...typeTextRuntimeOperationFacts({
      type: liveSession ?? typeTextUnavailable,
    }),
    ...touchRuntimeOperationFacts({
      unsupported:
        liveSession ??
        unavailableFact(
          PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
          'Revyl taps and fills at a point; it has no action for a hover or for a selector target.',
        ),
      tap: cell,
      longPress: cell,
      fill: cell,
    }),
    // A one-finger fling or pan is one timed drag of the plan's path. Whether this worker can time a
    // drag is a property of its session, so the interactor refuses a worker that cannot.
    ...gestureRuntimeOperationFacts({
      unsupported: liveSession ?? gestureUnavailable,
      plan: cell,
      directionalFling: cell,
      // An iOS session works in points, so it has no dp to convert to.
      ...(device.platform === 'android' ? { displayDensity: cell } : {}),
    }),
    // A scroll is one drag of the planned finger path, so it needs no gesture execution.
    ...scrollRuntimeOperationFacts({ scroll: cell }),
  });
}

/**
 * The navigation cells, which differ from focus and touch because they are device buttons rather
 * than point actions: `back` and `home` are actions of their own, so they do not follow the point
 * cells' availability.
 */
export function revylNavigationOperationFacts(
  device: Pick<DeviceInfo, 'platform'>,
  liveSession?: RuntimeOperationUnavailability,
) {
  if (liveSession) {
    return Object.freeze({
      ...backRuntimeOperationFacts({ back: liveSession }),
      ...orientationRuntimeOperationFacts({
        orientation: liveSession,
        unlock: liveSession,
      }),
      ...systemButtonRuntimeOperationFacts({ unsupported: liveSession }),
      ...tvRemoteRuntimeOperationFacts({ tvRemote: liveSession }),
    });
  }
  return Object.freeze({
    ...backRuntimeOperationFacts({
      back: device.platform === 'android' ? available : iosBackUnavailable,
    }),
    ...orientationRuntimeOperationFacts({
      orientation: available,
      unlock: orientationUnlockUnavailable,
    }),
    ...systemButtonRuntimeOperationFacts({
      unsupported: systemButtonUnavailable,
      home: available,
    }),
    ...tvRemoteRuntimeOperationFacts({ tvRemote: tvRemoteUnavailable }),
  });
}

/** The cells with no per-device split, refused on every Revyl session. */
export function revylUnsupportedOperationFacts(liveSession?: RuntimeOperationUnavailability) {
  return Object.freeze({
    ...voiceOverRuntimeOperationFacts(
      liveSession ??
        unavailableFact(
          PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
          'Revyl does not expose VoiceOver.',
        ),
    ),
    ...keyboardRuntimeOperationFacts({
      unsupported: liveSession ?? keyboardUnavailable,
    }),
    ...clipboardRuntimeOperationFacts({
      unsupported: liveSession ?? clipboardUnavailable,
    }),
    ...appEventRuntimeOperationFacts({
      triggerAppEvent: liveSession ?? REVYL_PUSH_UNAVAILABLE,
    }),
    ...alertRuntimeOperationFacts({
      read: liveSession ?? alertUnavailable,
      wait: liveSession ?? alertUnavailable,
      accept: liveSession ?? alertUnavailable,
      dismiss: liveSession ?? alertUnavailable,
    }),
    setFoldPose: liveSession ?? REVYL_FOLD_UNAVAILABLE,
    sendTelephonyEvent: liveSession ?? REVYL_TELEPHONY_UNAVAILABLE,
    pullDebugCrashes: unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
      'debug crashes targets physical iOS devices.',
    ),
  });
}

/**
 * The settings a live session writes through the worker's own actions. Each one is a device action
 * of its own rather than a point action, and `reset-keychain` exists only on an iOS simulator.
 */
export function revylSettingsOperationFacts(device: Pick<DeviceInfo, 'platform'>) {
  return settingsRuntimeOperationFacts({
    target: available,
    unsupported: settingUnavailable,
    write: {
      appearance: available,
      location: available,
      permission: available,
      'clear-app-state': available,
      'reset-keychain': device.platform === 'apple' ? available : keychainUnavailable,
    },
  });
}

/**
 * Binds the operations that reach the device through the session's interactor: the two captures,
 * focus, touch, one-finger gestures and scroll. Refused cells stay absent from the binding, so a refusal is the facts'
 * answer and never a call that reaches a throwing interactor.
 */
export function bindRevylInteractionOperations(
  params: Readonly<{
    device: DeviceInfo;
    signal: AbortSignal;
    getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined;
    presentIosAcquisition: SnapshotRuntimePresenter;
  }>,
) {
  const { device, signal } = params;
  const resolveInteractor = (runner: RunnerContext) => params.getInteractor(device, runner);
  const facts = revylInteractionOperationFacts(device);
  const snapshots = bindProviderSnapshotInteractor({
    device,
    signal,
    resolveInteractor,
    presentIosAcquisition: params.presentIosAcquisition,
  });
  const captureSnapshot: typeof snapshots.captureSnapshot = async (input) => ({
    ...(await snapshots.captureSnapshot(input)),
    foregroundOwnerApp: null,
  });
  return Object.freeze({
    captureSnapshot,
    captureSnapshotWithCustomActions: captureSnapshot,
    captureSnapshotWithoutActiveApp: captureSnapshot,
    ...bindProviderScreenshotInteractor({
      device,
      signal,
      resolveInteractor,
      captureCapabilities: revylCaptureCapabilities,
    }),
    ...bindProviderFocusInteractor({ device, signal, resolveInteractor }),
    ...bindProviderTypeTextInteractor({ device, signal, resolveInteractor }),
    ...bindProviderTouchInteractor({
      device,
      signal,
      resolveInteractor,
      facts,
      pause: async (milliseconds: number) => await sleep(milliseconds, undefined, { signal }),
    }),
    ...bindProviderGestureInteractor({
      device,
      signal,
      resolveInteractor,
      facts,
    }),
    ...bindProviderScrollInteractor({ device, signal, resolveInteractor }),
  });
}
