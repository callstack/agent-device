import type { SnapshotResult } from '@agent-device/contracts/interactor-types';
import type { CloudWebDriverPlatform } from './runtime.ts';

export type CloudWebDriverOperation =
  | 'lease'
  | 'inventory'
  | 'install'
  | 'launchArgs'
  | 'snapshot'
  | 'screenshot'
  | 'tap'
  | 'doubleTap'
  | 'longPress'
  | 'swipe'
  | 'scroll'
  | 'fill'
  | 'type'
  | 'keyboard'
  | 'back'
  | 'home'
  | 'orientation'
  | 'appSwitcher'
  | 'tvRemote'
  | 'volumeUp'
  | 'volumeDown'
  | 'power'
  | 'mute'
  | 'sleep'
  | 'wake'
  | 'mediaPlayPause'
  | 'mediaNext'
  | 'mediaPrevious'
  | 'mediaRewind'
  | 'mediaFastForward'
  | 'clipboard.read'
  | 'clipboard.write'
  | 'settings'
  | 'alert'
  | 'pinch'
  | 'rotateGesture'
  | 'transformGesture'
  | 'tapGesture'
  | 'logs'
  | 'record'
  | 'artifacts'
  | 'portReverse'
  | 'nativeSnapshotBackend';

export type CloudWebDriverSupportLevel = 'supported' | 'partial' | 'unsupported';

export type CloudWebDriverOperationCapability = {
  support: CloudWebDriverSupportLevel;
  note?: string;
};

export type CloudWebDriverCapabilityMap = Record<
  CloudWebDriverOperation,
  CloudWebDriverOperationCapability
>;

export type CloudWebDriverProviderCapabilities = {
  provider: string;
  platform: CloudWebDriverPlatform;
  snapshotBackend: Extract<SnapshotResult['backend'], 'android' | 'xctest'>;
  snapshotSource: 'appium-page-source';
  operations: CloudWebDriverCapabilityMap;
};

export type CloudWebDriverCapabilityOverrides = Partial<
  Record<CloudWebDriverOperation, CloudWebDriverSupportLevel | CloudWebDriverOperationCapability>
>;

const supported: CloudWebDriverOperationCapability = { support: 'supported' };
const unsupported: CloudWebDriverOperationCapability = { support: 'unsupported' };
const androidHardwareButton: CloudWebDriverOperationCapability = {
  support: 'partial',
  note: 'Uses provider/Appium mobile pressKey support where available.',
};

const BASE_WEBDRIVER_CAPABILITIES: CloudWebDriverCapabilityMap = {
  lease: supported,
  inventory: {
    support: 'partial',
    note: 'Inventory exposes only the leased cloud device, not the provider catalog.',
  },
  install: {
    support: 'partial',
    note: 'Requires provider-specific upload or a path visible to the remote Appium server.',
  },
  launchArgs: {
    support: 'unsupported',
    note: 'Launching with process arguments needs a driver-specific launch extension; the shared WebDriver activate path cannot carry them.',
  },
  snapshot: {
    support: 'partial',
    note: 'Uses Appium page source XML, not agent-device native snapshot backends.',
  },
  screenshot: supported,
  tap: supported,
  doubleTap: supported,
  longPress: supported,
  swipe: supported,
  scroll: {
    support: 'partial',
    note: 'Implemented as viewport-relative W3C pointer gestures.',
  },
  fill: supported,
  type: supported,
  keyboard: {
    support: 'partial',
    note: 'Enter presses Android keycode 66 through `mobile: pressKey` and types a newline into the focused iOS field; dismiss uses the Appium hide-keyboard route, and Android status uses the Appium keyboard probe.',
  },
  back: supported,
  home: {
    support: 'partial',
    note: 'Presses the XCUITest `mobile: pressButton` home button on iOS and KEYCODE_HOME through `mobile: pressKey` on Android.',
  },
  orientation: {
    support: 'partial',
    note: 'Uses the WebDriver rotation/orientation endpoints; four-way rotation collapses to portrait/landscape on drivers that only accept the two-way endpoint. Rotates the current display, so an activity that does not pin its orientation may need rotating again once it is foreground.',
  },
  appSwitcher: {
    support: 'unsupported',
    note: 'XCUITest `mobile: pressButton` has no app-switcher button.',
  },
  volumeUp: {
    support: 'partial',
    note: 'Uses provider/Appium mobile pressButton volumeup support where available; real devices only.',
  },
  volumeDown: {
    support: 'partial',
    note: 'Uses provider/Appium mobile pressButton volumedown support where available; real devices only.',
  },
  power: unsupported,
  mute: unsupported,
  sleep: unsupported,
  wake: unsupported,
  mediaPlayPause: unsupported,
  mediaNext: unsupported,
  mediaPrevious: unsupported,
  mediaRewind: unsupported,
  mediaFastForward: unsupported,
  tvRemote: unsupported,
  'clipboard.read': {
    support: 'partial',
    note: 'Uses provider/Appium clipboard extension support where available.',
  },
  'clipboard.write': {
    support: 'partial',
    note: 'Uses provider/Appium clipboard extension support where available.',
  },
  settings: unsupported,
  alert: unsupported,
  pinch: unsupported,
  rotateGesture: unsupported,
  transformGesture: unsupported,
  tapGesture: unsupported,
  logs: unsupported,
  record: unsupported,
  artifacts: unsupported,
  portReverse: unsupported,
  nativeSnapshotBackend: {
    support: 'unsupported',
    note: 'Cloud WebDriver cannot upload or run agent-device native runner/helper backends.',
  },
};

export function createCloudWebDriverCapabilities(options: {
  provider: string;
  platform: CloudWebDriverPlatform;
  overrides?: CloudWebDriverCapabilityOverrides;
}): CloudWebDriverProviderCapabilities {
  const base: CloudWebDriverCapabilityMap =
    options.platform === 'android'
      ? {
          ...BASE_WEBDRIVER_CAPABILITIES,
          appSwitcher: {
            support: 'partial',
            note: 'Presses KEYCODE_APP_SWITCH through `mobile: pressKey`.',
          },
          volumeUp: androidHardwareButton,
          volumeDown: androidHardwareButton,
          power: androidHardwareButton,
          mute: androidHardwareButton,
          sleep: androidHardwareButton,
          wake: androidHardwareButton,
          mediaPlayPause: androidHardwareButton,
          mediaNext: androidHardwareButton,
          mediaPrevious: androidHardwareButton,
          mediaRewind: androidHardwareButton,
          mediaFastForward: androidHardwareButton,
        }
      : BASE_WEBDRIVER_CAPABILITIES;
  return {
    provider: options.provider,
    platform: options.platform,
    snapshotBackend: options.platform === 'ios' ? 'xctest' : 'android',
    snapshotSource: 'appium-page-source',
    operations: applyCapabilityOverrides(base, options.overrides),
  };
}

export function capabilitySupported(
  capabilities: CloudWebDriverProviderCapabilities,
  operation: CloudWebDriverOperation,
): boolean {
  return capabilities.operations[operation].support !== 'unsupported';
}

export function unsupportedCapabilityMessage(
  capabilities: CloudWebDriverProviderCapabilities,
  operation: CloudWebDriverOperation,
): string {
  const capability = capabilities.operations[operation];
  const note = capability.note ? ` ${capability.note}` : '';
  return `${capabilities.provider} WebDriver runtime does not support ${operation}.${note}`;
}

function applyCapabilityOverrides(
  base: CloudWebDriverCapabilityMap,
  overrides: CloudWebDriverCapabilityOverrides | undefined,
): CloudWebDriverCapabilityMap {
  const next = { ...base };
  for (const [operation, override] of Object.entries(overrides ?? {}) as Array<
    [CloudWebDriverOperation, CloudWebDriverSupportLevel | CloudWebDriverOperationCapability]
  >) {
    next[operation] =
      typeof override === 'string'
        ? { ...base[operation], support: override }
        : { ...base[operation], ...override };
  }
  return next;
}

export function buildCloudWebDriverBaseCapabilities(
  platform: CloudWebDriverPlatform,
  deviceName: string,
  configured: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    platformName: platform === 'ios' ? 'iOS' : 'Android',
    'appium:deviceName': deviceName,
    ...configured,
  };
}
