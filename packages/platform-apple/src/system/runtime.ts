import {
  ALERT_INTERACTOR_OPERATIONS,
  alertRuntimeOperationFacts,
} from '@agent-device/contracts/alert-runtime';
import {
  APP_EVENT_INTERACTOR_OPERATIONS,
  appEventRuntimeOperationFacts,
} from '@agent-device/contracts/app-event-runtime';
import {
  CLIPBOARD_INTERACTOR_OPERATIONS,
  clipboardRuntimeOperationFacts,
} from '@agent-device/contracts/clipboard-runtime';
import {
  SETTINGS_INTERACTOR_OPERATIONS,
  settingsRuntimeOperationFacts,
} from '@agent-device/contracts/settings-runtime';
import {
  bindAdmittedLocalInteractorOperations,
  type InteractorOperationDefinition,
} from '@agent-device/contracts/interactor-operation-binding';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import {
  type RuntimeOperationFact,
  type RuntimeOperationUnavailability,
  PLATFORM_RUNTIME_REASONS,
} from '@agent-device/contracts/platform-runtime';
import {
  isHandheldAppleDevice,
  isHandheldAppleSimulator,
  isMacOs,
  resolveDeviceAppleOs,
  type DeviceInfo,
} from '@agent-device/kernel/device';
import type { AppleSimulatorSetting, MacOsHostSetting } from '../core/app-settings.ts';

const available = Object.freeze({ available: true } as const);

const clipboardKindUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  hint: 'clipboard is supported on Apple simulators and the macOS host.',
} as const);
const settingsKindUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  hint: 'Use an Apple simulator, the macOS host or a USB-connected iPhone for supported settings.',
} as const);
const settingsLeafUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'settings is supported on Apple simulators and the macOS host, not on physical devices of this OS.',
} as const);
const settingUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'Run `agent-device settings --help` for the settings each target serves.',
} as const);
const macOsSettingUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'The macOS host supports settings appearance and settings permission <grant|reset> <accessibility|screen-recording|input-monitoring>.',
} as const);
/**
 * Content size and BiometricKit_Sim notifications answer only on iPhone and iPad simulators. The
 * locale and time zone writes are admitted there too, and nowhere else in the Apple family.
 */
const handheldSimulatorUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'Select a booted iPhone or iPad simulator: this setting runs only there.',
} as const);
/**
 * Parity with the retired `supportsHostOrSimulatorSurface` closure: the Apple pasteboard is
 * reachable on any simulator (read through `simctl pbpaste`, written by the runner or, on tvOS,
 * `simctl pbcopy`) and directly on the macOS host; a physical tvOS/visionOS device has neither
 * route, and a physical iPhone or iPad has only the runner's write.
 */
const clipboardLeafUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'clipboard is supported on Apple simulators and the macOS host, not on physical devices of this OS.',
} as const);
/** The runner is a background process while an app is open, and iOS guards a background read. */
const clipboardReadPhysicalHandheldUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'A physical iPhone or iPad does not support clipboard read. To check what an app copied, paste it into a text field and read that field with snapshot.',
} as const);
/** iOS refuses a background write, and only CoreDevice can bring the runner to the front. */
const clipboardXctestBackendUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'clipboard write on a physical iPhone or iPad needs CoreDevice, and devicectl does not list this device. Type the text into a field with fill instead.',
} as const);

/**
 * The one host-or-simulator reading `clipboard` and `settings` share, and sharing it is parity
 * rather than convenience: the retired `supportsHostOrSimulatorSurface` closure gated both off
 * the same per-AppleOS `physicalDeviceSurfaces` row. Only the refusal wording differs, so each
 * caller supplies its own pair.
 */
function appleHostOrSimulatorFact(
  device: DeviceInfo,
  kindUnavailable: RuntimeOperationFact,
  leafUnavailable: RuntimeOperationFact,
): RuntimeOperationFact {
  if (device.kind !== 'simulator' && device.kind !== 'device') return kindUnavailable;
  const os = resolveDeviceAppleOs(device);
  if (device.kind === 'simulator') return available;
  return os === 'macos' ? available : leafUnavailable;
}

/**
 * The clipboard and host settings belong to the whole Mac, which an app device does not hold
 * (ADR 0035): another session may be driving another app beside it.
 */
const appDeviceHostStateUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceScope.reason,
  hint: 'This session holds one app of the Mac. Use a --surface desktop session for the clipboard and host settings.',
} as const);

function appleClipboardReadFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.hostApp) return appDeviceHostStateUnavailable;
  return appleHostOrSimulatorFact(
    device,
    clipboardKindUnavailable,
    isHandheldAppleDevice(device)
      ? clipboardReadPhysicalHandheldUnavailable
      : clipboardLeafUnavailable,
  );
}

/** Wider than the read by one leaf: the runner writes a physical iPhone's or iPad's pasteboard. */
function appleClipboardWriteFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind !== 'device' || !isHandheldAppleDevice(device)) {
    return appleClipboardReadFact(device);
  }
  return device.iosPhysicalDeviceBackend === 'xctest'
    ? clipboardXctestBackendUnavailable
    : available;
}

const appEventKindUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  hint: 'trigger-app-event is supported on Apple simulators and physical devices.',
} as const);

const alertKindUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
  hint: 'alert is supported on Apple simulators and physical devices.',
} as const);
const alertLeafUnavailable = Object.freeze({
  available: false,
  reason: PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
  hint: 'alert is supported on Apple simulators, the macOS host, and physical iPhones and iPads.',
} as const);

/**
 * Parity with the retired `supportsAlertSurface` closure, which was the host-or-simulator reading
 * widened by the physical iPhone and iPad, which share one runner profile. tvOS and visionOS
 * devices stay closed exactly as that closure left them — not because the runner could not reach
 * them, but because nobody has verified it there.
 */
function appleAlertFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind !== 'simulator' && device.kind !== 'device') return alertKindUnavailable;
  const os = resolveDeviceAppleOs(device);
  if (device.kind === 'simulator' || os === 'macos' || isHandheldAppleDevice(device)) {
    return available;
  }
  return alertLeafUnavailable;
}

/**
 * No apple-family closure ever gated `trigger-app-event` beyond its capability bucket
 * (`{ simulator, device }`): the deep link opens through the same interactor `open` every Apple
 * leaf drives.
 */
function appleAppEventFact(device: DeviceInfo): RuntimeOperationFact {
  if (device.kind !== 'simulator' && device.kind !== 'device') return appEventKindUnavailable;
  return available;
}

/**
 * The clipboard denial this leaf reports for a half it does not name: the leaf's own refusal where
 * it has one, since a leaf that serves clipboard today has no clipboard refusal to state.
 */
function appleClipboardFamilyUnavailable(device: DeviceInfo): RuntimeOperationUnavailability {
  const cell = appleClipboardReadFact(device);
  return cell.available ? clipboardLeafUnavailable : cell;
}

function appleSettingsFacts(device: DeviceInfo) {
  if (
    !device.hostApp &&
    !isMacOs(device) &&
    device.target !== 'desktop' &&
    device.kind === 'device' &&
    resolveDeviceAppleOs(device) === 'ios'
  ) {
    const target =
      device.iosPhysicalDeviceBackend === 'xctest'
        ? ({
            available: false,
            reason: PLATFORM_RUNTIME_REASONS.unsupportedDeviceBackend.reason,
            hint: 'Connect the iPhone through Xcode (CoreDevice) to change Wi-Fi or Airplane Mode.',
          } as const)
        : available;
    return settingsRuntimeOperationFacts({
      target,
      unsupported: settingUnavailable,
      write: { wifi: available, airplane: available },
    });
  }
  const target = device.hostApp
    ? appDeviceHostStateUnavailable
    : appleHostOrSimulatorFact(device, settingsKindUnavailable, settingsLeafUnavailable);
  if (isMacOs(device)) {
    return settingsRuntimeOperationFacts({
      target,
      unsupported: macOsSettingUnavailable,
      write: {
        appearance: available,
        permission: available,
      } satisfies Record<MacOsHostSetting, RuntimeOperationFact>,
    });
  }
  const handheld = isHandheldAppleSimulator(device) ? available : handheldSimulatorUnavailable;
  return settingsRuntimeOperationFacts({
    target,
    unsupported: settingUnavailable,
    write: {
      wifi: available,
      airplane: available,
      location: available,
      appearance: available,
      'clear-app-state': available,
      'reset-keychain': available,
      permission: available,
      'text-size': handheld,
      timezone: handheld,
      locale: handheld,
      faceid: handheld,
      touchid: handheld,
    } satisfies Record<AppleSimulatorSetting, RuntimeOperationFact>,
    read: { 'text-size': handheld },
  });
}

/** The system-surface cells: clipboard read/write, app-event delivery, settings, and alerts. */
export function appleSystemFacts(device: DeviceInfo) {
  // The four alert legs share one cell: an Apple leaf whose backend can read an alert can also
  // press its buttons, so splitting them would invent a cell no Apple owner is ever in.
  const alert = appleAlertFact(device);
  return Object.freeze({
    ...clipboardRuntimeOperationFacts({
      unsupported: appleClipboardFamilyUnavailable(device),
      read: appleClipboardReadFact(device),
      write: appleClipboardWriteFact(device),
    }),
    ...alertRuntimeOperationFacts({ read: alert, wait: alert, accept: alert, dismiss: alert }),
    ...appEventRuntimeOperationFacts({ triggerAppEvent: appleAppEventFact(device) }),
    ...appleSettingsFacts(device),
  });
}

/** The rows of the families {@link appleSystemFacts} declares, in catalog order. */
const APPLE_SYSTEM_INTERACTOR_OPERATIONS: readonly InteractorOperationDefinition<PlatformRuntimeOperations>[] =
  [
    ...CLIPBOARD_INTERACTOR_OPERATIONS,
    ...APP_EVENT_INTERACTOR_OPERATIONS,
    ...SETTINGS_INTERACTOR_OPERATIONS,
    ...ALERT_INTERACTOR_OPERATIONS,
  ];

/** Binds whichever system operations {@link appleSystemFacts} admitted. */
export function createAppleSystemOperations(params: {
  host: Pick<PlatformRuntimeHost, 'localInteractors'>;
  device: DeviceInfo;
  signal: AbortSignal;
}) {
  const { host, device, signal } = params;
  return bindAdmittedLocalInteractorOperations({
    operations: APPLE_SYSTEM_INTERACTOR_OPERATIONS,
    device,
    signal,
    resolveInteractor: host.localInteractors.resolve,
    facts: appleSystemFacts(device),
  });
}
