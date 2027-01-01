import type {
  AppDeploymentInput,
  DeployMaterializedAppInput,
  MaterializeAppSourceInput,
  MaterializedAppSource,
} from '@agent-device/contracts/app-deployment-runtime';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import { keyboardRuntimeOperationFacts } from '@agent-device/contracts/keyboard-runtime';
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
import { bindAdmittedProviderInteractorOperations } from '@agent-device/contracts/interactor-operation-binding';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import { alertRuntimeOperationFacts } from '@agent-device/contracts/alert-runtime';
import { settingsRuntimeOperationFacts } from '@agent-device/contracts/settings-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import { orientationRuntimeOperationFacts } from '@agent-device/contracts/orientation-runtime';
import { tvRemoteRuntimeOperationFacts } from '@agent-device/contracts/tv-remote-runtime';
import {
  type DeviceBinding,
  type RuntimeFacts,
  type RuntimeOperationFact,
  type RuntimeOperationUnavailability,
  type RuntimeOwnerRef,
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
  createFullyUnavailablePlatformRuntimeFacts,
  createUnavailablePlatformRuntimeFacts,
} from '@agent-device/contracts/platform-runtime-unavailable';
import {
  bindProviderScreenshotInteractor,
  screenshotRuntimeOperationFacts,
  defaultCaptureOnly,
} from '@agent-device/contracts/screenshot-runtime';
import {
  bindProviderSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import {
  bindProviderTypeTextInteractor,
  typeTextRuntimeOperationFacts,
} from '@agent-device/contracts/type-text-runtime';
import {
  bindProviderTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import { viewportRuntimeOperationFacts } from '@agent-device/contracts/viewport-runtime';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { type WebDriverDeploymentRuntime, webDriverInactiveSession } from './runtime-deployment.ts';
import { bindWebDriverApplicationLifecycle } from './lifecycle.ts';
import {
  capabilitySupported,
  unsupportedCapabilityMessage,
  type CloudWebDriverOperation,
  type CloudWebDriverProviderCapabilities,
} from './capabilities.ts';

type WebDriverPlatformDeploymentRuntime = Pick<
  WebDriverDeploymentRuntime,
  'fact' | 'deployApp' | 'deployMaterializedApp'
>;

const available = Object.freeze({ available: true } as const);
const appLogUnavailable = unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason);
/**
 * A live `network dump` needs a source the session can read. A hosted provider keeps traffic on its
 * own side: whatever the provider captures at all, it publishes only once its session ends, through
 * the provider's own dashboard or session records. Nothing is readable live, and the runtime must
 * not answer with an empty dump that looks like "no traffic".
 */
const networkCaptureUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.networkCapturePostSession.reason,
  'The provider publishes any network capture only after its session ends, on the provider dashboard.',
);
const recordingUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose screen recording.',
);
const headlessUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Headless boot is unavailable for provider-owned devices.',
);
const appsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
  'WebDriver provider runtimes do not expose app inventory.',
);
const deploymentUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose app deployment.',
);
const pushUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Push notifications are unavailable for WebDriver provider-owned devices.',
);
const mediaUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Adding a photo to the gallery is unavailable for WebDriver provider-owned devices.',
);
const inactiveSession = webDriverInactiveSession;
const snapshotUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose snapshot capture for this device.',
);
const screenshotUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose screenshot capture for this device.',
);
const snapshotCustomActionsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose iOS simulator custom snapshot actions.',
);
const viewportUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose viewport resizing.',
);

/**
 * A point read is a local-tool operation (adb uiautomator, the XCUITest runner, the macOS
 * helper). A WebDriver owner's transport carries none of them, so the owner reports no live
 * read and `get` answers from the captured tree; provider ownership never borrows the local
 * family read.
 */
const focusUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose focus for this device.',
);
const typeUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose text entry for this device.',
);
const gestureUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose gestures for this device.',
);
const scrollUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose scrolling for this device.',
);
const iosMultiTouchUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Two-finger gesture synthesis is not available on iOS devices reached through a WebDriver provider.',
);
const elementTextUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes read element text from the captured tree only.',
);
const backUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose back for this device.',
);
const homeUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose home for this device.',
);
const orientationUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose orientation for this device.',
);
/** The WebDriver interactor's own `tvRemote` always throws unsupported (no capability declares
 * it), so this cell is unavailable unconditionally rather than gated by interactor reachability. */
const tvRemoteUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose tv-remote.',
);
/**
 * `keyboardEnter`/`keyboardDismiss` call `requireSupport('keyboard')` inside the interactor, so a
 * provider whose declared capability map refuses them still refuses at call time; this cell states
 * whether the runtime has a reachable interactor to ask at all. `keyboardStatus` is iOS's gap:
 * the probe's result shape is Android's.
 */
const keyboardUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose this keyboard action for this device.',
);

/**
 * The interactor's own `readClipboard`/`writeClipboard` call `requireSupport('clipboard.read')` /
 * `('clipboard.write')`, so a provider whose declared capability map refuses the extension still
 * refuses at call time. This cell states the seam the same way `back`/`home` do: what the fact
 * answers is whether this runtime has a reachable interactor to ask at all.
 */
const clipboardUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose clipboard access for this device.',
);

/**
 * `appSwitcher` calls `requireSupport('appSwitcher')` inside the interactor, so a provider whose
 * declared capability map refuses the button still refuses at call time. This cell states the
 * seam the same way `back`/`home` do: whether this runtime has a reachable interactor to ask.
 */
const appSwitcherUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose the app switcher for this device.',
);

/**
 * The Action Button is the one system button this family still denies outright: no WebDriver
 * `mobile:` script presses hardware such as the iPhone Action Button, so there is deliberately no
 * capability key for it, which would advertise a button this provider can never press. The
 * hardware-button keys below are the family's declared-capability cells instead.
 */
const systemButtonUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'No WebDriver backend presses this system button.',
);

/**
 * The hardware-button legs ride `mobile: pressButton` / `mobile: pressKey`, so the cell reads the
 * seam the same way `home` does: a reachable interactor plus the provider's declaration. The
 * declaration carries the platform split — the iOS capability map marks `power` and the extended
 * keys unsupported, the Android map does not — so nothing here restates it as a device-kind rule.
 */
const hardwareButtonUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose hardware-button for this device.',
);

/** No WebDriver `mobile:` script poses a foldable hinge; the refusal is unconditional like the Action Button's. */
const foldUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'fold runs a HID helper through simctl spawn inside a foldable iPhone simulator on the daemon host; a WebDriver backend has no such simulator.',
);

const shakeUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  "shake goes through simctl or the Android emulator console on the daemon host; agent-device does not drive a WebDriver backend's own shake.",
);

const telephonyUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  "telephony sends calls and SMS to an Android emulator's console through local adb; agent-device does not drive a WebDriver backend's own call or SMS simulation.",
);

/**
 * The WebDriver interactor supplies no alert members at all: ADR 0019 keeps a stub that throws
 * `unsupported` out of an interactor, and the provider's capability map declares
 * `alert: unsupported`, so this cell is unavailable unconditionally rather than gated by
 * interactor reachability.
 */
const alertUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose native alert handling.',
);

/**
 * The WebDriver interactor's own `setSetting` always throws unsupported (its capability map
 * declares `settings: unsupported`), so this cell is unavailable unconditionally rather than
 * gated by interactor reachability — the same shape `tvRemote` takes.
 */
const settingsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose device settings.',
);

const appEventUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose app-event delivery for this device.',
);

const appStateUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose a foreground app-state operation.',
);
const microphoneUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver does not support microphone injection. Select a local iOS Simulator on macOS.',
);
const audioProbeUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'This WebDriver provider runtime does not expose the audio probe.',
);
const prepareUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Apple runner preparation is unavailable for WebDriver-owned devices.',
);
const openTargetUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver open is supported only for its owned iOS or Android mobile-device sessions.',
);
const closeTargetUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver close is supported only for its owned iOS or Android mobile-device sessions.',
);
const runtimeHintsUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'Runtime hints are not applied to provider-owned devices.',
);
const portReverseUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
  'WebDriver provider runtimes do not expose port reverse.',
);

function webDriverLifecycleFacts(device: DeviceInfo) {
  const selectedMobileDevice =
    (device.platform === 'android' && device.kind === 'device' && device.target === 'mobile') ||
    (device.platform === 'apple' &&
      device.kind === 'device' &&
      device.target === 'mobile' &&
      device.appleOs === 'ios');
  const target = selectedMobileDevice ? available : openTargetUnavailable;
  const close = selectedMobileDevice ? available : closeTargetUnavailable;
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: target,
    prepareApplicationOpen: target,
    openApplication: target,
    applyRuntimeHints: runtimeHintsUnavailable,
    clearRuntimeHints: runtimeHintsUnavailable,
    closeApplication: close,
    finalizeApplicationClose: close,
    prepareAppleRunner: prepareUnavailable,
    configureProviderPortReverse: portReverseUnavailable,
  });
}
/** How this provider instance was configured: identity, session liveness, and declared capture. */
export type WebDriverPlatformRuntimeOptions = Readonly<{
  host: PlatformRuntimeHost;
  owner: Extract<RuntimeOwnerRef, { kind: 'provider-runtime' }>;
  ownsDevice(device: DeviceInfo): boolean;
  isSessionActive?(device: DeviceInfo): boolean;
  deployment?: WebDriverPlatformDeploymentRuntime;
  /**
   * The provider's declared capability map — the same one `webdriver-interactor.ts` refuses
   * against at call time. Fact generation reads it so an operation this provider declares
   * unsupported is stated unavailable up front instead of admitted and then thrown out of
   * (ADR 0019 §2: no stubs that throw `unsupported` after binding).
   */
  capabilities: CloudWebDriverProviderCapabilities;
  screenshotAvailable?: boolean;
  snapshotAvailable?: boolean;
  getInteractor?(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined;
}>;

export function createWebDriverPlatformRuntimeOwner(
  options: WebDriverPlatformRuntimeOptions,
): PlatformRuntimeOwner {
  return Object.freeze({
    owner: options.owner,
    ownsDevice: options.ownsDevice,
    inspectFacts: async (device) => webDriverFacts(options, device),
    bind: async (request) => {
      if (
        request.intent.kind === 'exact-owner' &&
        !sameRuntimeOwner(request.intent.owner, options.owner)
      ) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'WebDriver runtime owner identity does not match',
        );
      }
      if (!options.ownsDevice(request.device)) {
        throw new AppError('UNSUPPORTED_PLATFORM', 'WebDriver runtime does not own this device');
      }
      if (!webDriverSessionActive(options, request.device)) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'The WebDriver provider session is no longer active for this device.',
        );
      }
      return bindWebDriverPlatformRuntime(options, request.device, request.scope.signal);
    },
    shutdown: async () => undefined,
  });
}

/** The seven interactor-backed operations, each independently gated by its own admitted fact. */
function webDriverInteractionOperations(
  options: WebDriverPlatformRuntimeOptions,
  device: DeviceInfo,
  signal: AbortSignal,
  facts: RuntimeFacts<PlatformRuntimeOperations>,
): Partial<DeviceBinding<PlatformRuntimeOperations>['operations']> {
  const resolver = {
    device,
    signal,
    resolveInteractor: (runner: RunnerContext) => options.getInteractor?.(device, runner),
    presentIosAcquisition: options.host.snapshot.presentIosAcquisition,
  };
  return {
    ...(facts.operations.captureSnapshot.available ? bindProviderSnapshotInteractor(resolver) : {}),
    ...(facts.operations.captureScreenshot.available
      ? bindProviderScreenshotInteractor({
          ...resolver,
          captureCapabilities: defaultCaptureOnly(
            'a WebDriver session captures through its provider',
          ),
        })
      : {}),
    ...(facts.operations.focusPoint.available ? bindProviderFocusInteractor(resolver) : {}),
    ...(facts.operations.typeText.available ? bindProviderTypeTextInteractor(resolver) : {}),
    ...bindProviderGestureInteractor({ ...resolver, facts: facts.operations }),
    ...(facts.operations.scrollDirection.available ? bindProviderScrollInteractor(resolver) : {}),
    ...bindAdmittedProviderInteractorOperations({
      operations: INTERACTOR_OPERATIONS,
      ...resolver,
      facts: facts.operations,
    }),
    ...whenAdmitted(facts.operations.tapPoint, () =>
      bindProviderTouchInteractor({
        ...resolver,
        facts: facts.operations,
        pause: async (milliseconds) => await options.host.clock.sleep(milliseconds, signal),
      }),
    ),
  };
}

function bindWebDriverPlatformRuntime(
  options: WebDriverPlatformRuntimeOptions,
  device: DeviceInfo,
  signal: AbortSignal,
): DeviceBinding<PlatformRuntimeOperations> {
  const facts = webDriverFacts(options, device);
  const deploy = facts.operations.deployApp;
  const operations: DeviceBinding<PlatformRuntimeOperations>['operations'] = Object.freeze({
    ensureReady: async () => ({ ...device, booted: true }),
    bootTarget: async () => ({ ...device, booted: true }),
    ...availableApplicationLifecycleOperations(
      bindWebDriverApplicationLifecycle({
        device,
        signal,
        getInteractor: (selectedDevice, runner) => options.getInteractor?.(selectedDevice, runner),
      }),
      facts.operations,
    ),
    ...webDriverInteractionOperations(options, device, signal, facts),
    ...(deploy.available && options.deployment
      ? {
          deployApp: async (input: AppDeploymentInput) =>
            await options.deployment!.deployApp(device, input, signal),
          materializeAppSource: async (input: MaterializeAppSourceInput) =>
            await materializeWebDriverSource(options.host, device, input, signal),
          deployMaterializedApp: async (input: DeployMaterializedAppInput) =>
            await options.deployment!.deployMaterializedApp(device, input, signal),
        }
      : {}),
  });
  return Object.freeze({
    device,
    owner: options.owner,
    facts,
    operations,
    [Symbol.asyncDispose]: async () => undefined,
  });
}

/** A cell this provider serves through its own interactor: reachability is the whole gate. */
function interactorCell(
  reachable: boolean,
  whenUnreachable: RuntimeOperationUnavailability,
): RuntimeOperationFact {
  return reachable ? available : whenUnreachable;
}

/**
 * Reachability AND the provider's own declaration. `webdriver-interactor.ts` refuses at call time
 * through `capabilitySupported`, so admission reads the same predicate and the same map: a
 * provider configured with `capabilityOverrides: { 'clipboard.read': 'unsupported' }` now refuses
 * at admission, where the caller can see it in `capabilities`, instead of binding and throwing.
 *
 * The refusal carries the provider's own note, so the message a caller sees is the one the
 * capability map author wrote.
 */
function declaredCapabilityCell(
  params: Readonly<{
    reachable: boolean;
    capabilities: CloudWebDriverProviderCapabilities;
    operation: CloudWebDriverOperation;
    whenUnreachable: RuntimeOperationUnavailability;
  }>,
): RuntimeOperationFact {
  if (!params.reachable) return params.whenUnreachable;
  if (capabilitySupported(params.capabilities, params.operation)) return available;
  return unavailableFact(
    PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
    unsupportedCapabilityMessage(params.capabilities, params.operation),
  );
}

function webDriverFacts(
  options: Omit<WebDriverPlatformRuntimeOptions, 'host'>,
  device: DeviceInfo,
): RuntimeFacts<PlatformRuntimeOperations> {
  if (!webDriverSessionActive(options, device)) {
    return createUnavailablePlatformRuntimeFacts(device, options.owner, {
      ...createFullyUnavailablePlatformRuntimeFacts(inactiveSession),
      fold: foldUnavailable,
      telephony: telephonyUnavailable,
    });
  }
  const deployment = options.deployment?.fact(device) ?? deploymentUnavailable;
  const unavailable = createUnavailablePlatformRuntimeFacts(device, options.owner, {
    appLog: appLogUnavailable,
    appDeployment: deploymentUnavailable,
    network: appLogUnavailable,
    screenRecording: recordingUnavailable,
    screenshot: screenshotUnavailable,
    viewport: viewportUnavailable,
    focus: focusUnavailable,
    gesture: gestureUnavailable,
    scroll: scrollUnavailable,
    typeText: typeUnavailable,
    touch: typeUnavailable,
    elementText: elementTextUnavailable,
    back: backUnavailable,
    orientation: orientationUnavailable,
    tvRemote: tvRemoteUnavailable,
    keyboard: keyboardUnavailable,
    voiceOver: unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
      'WebDriver provider runtimes do not expose VoiceOver.',
    ),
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
    microphone: microphoneUnavailable,
    audioProbeCapture: audioProbeUnavailable,
    audioProbeQuery: audioProbeUnavailable,
    perf: audioProbeUnavailable,
    lifecycle: webDriverLifecycleFacts(device),
  });
  // Both capture cells need the same reachability: an interactor this provider can drive, on a
  // device shape it supports. Each then adds its own declared-capability gate.
  const reachable = options.getInteractor !== undefined && webDriverInteractorDevice(device);
  const snapshotCell =
    reachable && options.snapshotAvailable !== false ? available : snapshotUnavailable;
  const screenshotCell =
    reachable && options.screenshotAvailable !== false ? available : screenshotUnavailable;
  // One binding of the shared predicate, so every keyed operation below reads the same way.
  const declared = (
    operation: CloudWebDriverOperation,
    whenUnreachable: RuntimeOperationUnavailability,
  ) =>
    declaredCapabilityCell({
      reachable,
      capabilities: options.capabilities,
      operation,
      whenUnreachable,
    });
  return Object.freeze({
    device: unavailable.device,
    operations: {
      ...unavailable.operations,
      deployApp: deployment,
      materializeAppSource: deployment,
      deployMaterializedApp: deployment,
      sendPushNotification: pushUnavailable,
      addMedia: mediaUnavailable,
      appState: appStateUnavailable,
      ...snapshotRuntimeOperationFacts({
        capture: snapshotCell,
        customActions: snapshotCustomActionsUnavailable,
        withoutActiveApp: snapshotCell,
      }),
      ...screenshotRuntimeOperationFacts({ capture: screenshotCell }),
      // Focus rides the same provider interactor the captures do, so it needs the same
      // reachability and nothing more: this provider drives touch wherever it can drive a capture.
      ...focusRuntimeOperationFacts({ focus: interactorCell(reachable, focusUnavailable) }),
      ...typeTextRuntimeOperationFacts({ type: declared('type', typeUnavailable) }),
      ...touchRuntimeOperationFacts({
        unsupported: focusUnavailable,
        tap: declared('tap', focusUnavailable),
        longPress: declared('longPress', focusUnavailable),
        fill: declared('fill', typeUnavailable),
        // Text entry, not focus, is what this provider lacks for the ref-addressed fill.
        fillRef: typeUnavailable,
      }),
      // Gestures and scrolling ride the same provider interactor the captures do, so they need the
      // same reachability. The one extra gate is multi-touch: this provider reaches iOS only through
      // its own WebDriver interactor, which has no two-finger synthesis, not the Apple runner.
      ...gestureRuntimeOperationFacts({
        unsupported: gestureUnavailable,
        plan: interactorCell(reachable, gestureUnavailable),
        directionalFling: interactorCell(reachable, gestureUnavailable),
        multiTouch: webDriverMultiTouchCell(device, reachable),
        targetAuthoredDrag: interactorCell(reachable, gestureUnavailable),
        viewport: interactorCell(reachable, gestureUnavailable),
        // UiAutomator2 reports the display density; XCUITest has no dp to convert to.
        ...(device.platform === 'android'
          ? { displayDensity: interactorCell(reachable, gestureUnavailable) }
          : {}),
      }),
      ...scrollRuntimeOperationFacts({ scroll: declared('scroll', scrollUnavailable) }),
      // `back`/`home`/`orientation` ride the same reachable interactor; `tvRemote` always throws
      // unsupported in this interactor regardless of reachability (no capability declares it).
      ...backRuntimeOperationFacts({ back: declared('back', backUnavailable) }),
      ...orientationRuntimeOperationFacts({
        orientation: declared('orientation', orientationUnavailable),
      }),
      ...tvRemoteRuntimeOperationFacts({ tvRemote: tvRemoteUnavailable }),
      // Dismiss rides the same reachable interactor `back`/`home` do, over the driver's
      // hide-keyboard route. Status is the Appium keyboard probe, whose result shape is Android's
      // IME probe, so only an Android device serves it.
      ...keyboardRuntimeOperationFacts({
        unsupported: keyboardUnavailable,
        dismiss: declared('keyboard', keyboardUnavailable),
        // Enter is proven on Android only: the newline-through-`/keys` route is written for
        // XCUITest but has not run against it, so an iOS device refuses until it has.
        ...(device.platform === 'android'
          ? {
              enter: declared('keyboard', keyboardUnavailable),
              status: declared('keyboard', keyboardUnavailable),
            }
          : {}),
      }),
      // Clipboard rides the same reachable interactor `back`/`home` do; the declared-capability
      // gate stays inside the interactor, where it already lives.
      //
      // R55 cell delta, deliberate: the retired `supportsHostOrSimulatorSurface` closure refused
      // `clipboard` on every provider-owned physical Apple device, because it was a LOCAL-Apple
      // predicate (host helper or simulator) being applied to a device this provider drives over
      // Appium — which does expose the clipboard extension. The refusal moves to where it can be
      // true: the interactor, per session.
      ...clipboardRuntimeOperationFacts({
        unsupported: clipboardUnavailable,
        read: declared('clipboard.read', clipboardUnavailable),
        write: declared('clipboard.write', clipboardUnavailable),
      }),
      ...systemButtonRuntimeOperationFacts({
        unsupported: systemButtonUnavailable,
        home: declared('home', homeUnavailable),
        appSwitcher: declared('appSwitcher', appSwitcherUnavailable),
        shake: shakeUnavailable,
        // Volume and power ride the backend's own hardware-key route and read the same
        // declared-capability seam `home` uses; the iOS platform map declares power and the
        // extended keys unsupported, so the declaration — not a device-kind guess — refuses them.
        volumeUp: declared('volumeUp', hardwareButtonUnavailable),
        volumeDown: declared('volumeDown', hardwareButtonUnavailable),
        power: declared('power', hardwareButtonUnavailable),
        mute: declared('mute', hardwareButtonUnavailable),
        sleep: declared('sleep', hardwareButtonUnavailable),
        wake: declared('wake', hardwareButtonUnavailable),
        mediaPlayPause: declared('mediaPlayPause', hardwareButtonUnavailable),
        mediaNext: declared('mediaNext', hardwareButtonUnavailable),
        mediaPrevious: declared('mediaPrevious', hardwareButtonUnavailable),
        mediaRewind: declared('mediaRewind', hardwareButtonUnavailable),
        mediaFastForward: declared('mediaFastForward', hardwareButtonUnavailable),
      }),
      setFoldPose: foldUnavailable,
      sendTelephonyEvent: telephonyUnavailable,
      pullDebugCrashes: unavailableFact(
        PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
        'debug crashes targets physical iOS devices.',
      ),
      // The deep link opens through the same reachable interactor `open` every lifecycle command
      // drives on this provider.
      ...appEventRuntimeOperationFacts({
        triggerAppEvent: interactorCell(reachable, appEventUnavailable),
      }),
      ...settingsRuntimeOperationFacts({
        target: settingsUnavailable,
        unsupported: settingsUnavailable,
        write: {},
      }),
      // R59 cell delta, deliberate: the retired `supportsAlertSurface` closure ADMITTED `alert` on
      // a provider-owned physical iOS device (it keyed on `appleOs === 'ios'` alone), and the
      // handler then drove the LOCAL XCTest runner against a device living in someone else's
      // cloud. Nothing this provider owns can serve an alert leg, so it states that up front
      // instead of admitting and failing mid-execution (ADR 0019 §2).
      ...alertRuntimeOperationFacts({
        read: alertUnavailable,
        wait: alertUnavailable,
        accept: alertUnavailable,
        dismiss: alertUnavailable,
      }),
      ...viewportRuntimeOperationFacts({ setViewport: viewportUnavailable }),
      ensureReady: available,
      bootTarget: available,
      bootTargetHeadless: headlessUnavailable,
      listApps: appsUnavailable,
      // Stated here rather than through the `network` cell: `network` is the fallback the shared
      // hub gives every optional cell this owner leaves unclassified, so putting the network-capture
      // reason there would report it for unrelated reads. Only this cell refuses post-session.
      networkDump: networkCaptureUnavailable,
      shutdownTarget: unavailableFact(
        PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
        'WebDriver owns the target lifecycle for provider-owned devices.',
      ),
    },
  });
}

/** Two-finger synthesis is an Apple runner capability, and this provider never uses the runner. */
function webDriverMultiTouchCell(device: DeviceInfo, reachable: boolean): RuntimeOperationFact {
  if (!reachable) return gestureUnavailable;
  return device.platform === 'apple' ? iosMultiTouchUnavailable : available;
}

/** The device shapes this provider can reach at all through its own WebDriver interactor. */
function webDriverInteractorDevice(device: DeviceInfo): boolean {
  return (
    device.kind === 'device' &&
    device.target === 'mobile' &&
    (device.platform === 'android' || (device.platform === 'apple' && device.appleOs === 'ios'))
  );
}

function webDriverSessionActive(
  options: Readonly<{
    ownsDevice(device: DeviceInfo): boolean;
    isSessionActive?(device: DeviceInfo): boolean;
  }>,
  device: DeviceInfo,
): boolean {
  return options.isSessionActive?.(device) ?? options.ownsDevice(device);
}

async function materializeWebDriverSource(
  host: PlatformRuntimeHost,
  device: DeviceInfo,
  input: MaterializeAppSourceInput,
  signal: AbortSignal,
): Promise<MaterializedAppSource> {
  return device.platform === 'apple'
    ? await host.appleDeployment.prepareArtifact(input, { signal })
    : await host.androidDeployment.prepareArtifact(input, { signal });
}
