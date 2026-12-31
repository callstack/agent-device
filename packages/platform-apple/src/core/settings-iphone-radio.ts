import type { AppleRunnerCommandOptions, RunnerCommand } from '@agent-device/apple-runner';
import { Deadline, pollUntilSettled } from '@agent-device/host-kit/retry';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, discloseDispatch, type ReasonTable } from '@agent-device/kernel/errors';
import { withKeyedLock } from '@agent-device/kernel/keyed-lock';
import { isPositiveFiniteRect } from '@agent-device/kernel/rect';
import { centerOfRect, type Rect, type RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { readAppleSnapshotResult } from '../snapshot-presentation.ts';
import { launchCoreDeviceApp, requireWiredIosConnection } from './physical-device-coredevice.ts';
import { runAppleRunnerCommand } from './runner-client.ts';

type Radio = 'wifi' | 'airplane';
type Send = (command: RunnerCommand) => Promise<Record<string, unknown>>;
type RadioTarget = {
  control: RawSnapshotNode;
  previous: boolean;
  wifiRowLabel: string | undefined;
};
type SettingsTarget =
  | { role: 'switch'; node: RawSnapshotNode; previous: boolean }
  | { role: 'wifiRow'; node: RawSnapshotNode }
  | { role: 'back'; node: RawSnapshotNode };

const preferences = 'com.apple.Preferences';
const WIFI_PAGE_URL = 'prefs:root=WIFI';
const MAX_NAVIGATION_STEPS = 6;
const SETTLE_TIMEOUT_MS = 4500;
const SETTLE_INTERVAL_MS = 200;
const radioLocks = new Map<string, Promise<unknown>>();

/** Settings exposes these accessibility identifiers in every language. */
const identifiers = {
  airplaneSwitch: 'com.apple.settings.airplaneMode',
  wifiSwitch: 'wifiSettings.powerToggle',
  wifiRow: 'com.apple.settings.wifi',
  backButton: 'BackButton',
} as const;

/** Why a radio change refuses while working the iPhone Settings surface. */
const IOS_RADIO_SETTINGS_REASONS = {
  // The Settings screen could not be read, so the requested switch could not be inspected.
  screenUnavailable: { reason: 'ios-radio-screen-unavailable', commands: ['settings'] },
  // A Settings control needed to navigate to or change the switch had no usable screen bounds, so that tap was not sent.
  controlBoundsUnavailable: {
    reason: 'ios-radio-control-bounds-unavailable',
    commands: ['settings'],
  },
  // The requested switch and its current value could not be identified in Settings.
  switchUnreadable: { reason: 'ios-radio-switch-unreadable', commands: ['settings'] },
  // The switch was tapped but the device did not confirm the requested state.
  notConfirmed: { reason: 'ios-radio-not-confirmed', commands: ['settings'] },
} as const satisfies ReasonTable<'settings'>;

function switchState(node: RawSnapshotNode): boolean | undefined {
  if (node.value === '1' || node.value === 'true') return true;
  if (node.value === '0' || node.value === 'false') return false;
  return undefined;
}

function radioSwitch(node: RawSnapshotNode, radio: Radio): boolean {
  return node.type === 'Switch' && node.identifier === radioSwitchIdentifier(radio);
}

function radioSwitchIdentifier(radio: Radio): string {
  return radio === 'wifi' ? identifiers.wifiSwitch : identifiers.airplaneSwitch;
}

function uniqueNode(
  nodes: RawSnapshotNode[],
  predicate: (node: RawSnapshotNode) => boolean,
): RawSnapshotNode | undefined {
  const matches = nodes.filter(predicate);
  return matches.length === 1 ? matches[0] : undefined;
}

function normalizeDashes(value: string): string {
  return value.replaceAll(/[\u2010-\u2015\u2212]/g, '-');
}

function switchNode(
  nodes: RawSnapshotNode[],
  radio: Radio,
  wifiRowLabel: string | undefined,
): RawSnapshotNode | undefined {
  const identified = uniqueNode(nodes, (node) => radioSwitch(node, radio));
  if (identified) return identified;
  const onRoot = nodes.some(
    (node) =>
      node.identifier === identifiers.wifiRow || node.identifier === identifiers.airplaneSwitch,
  );
  if (radio === 'wifi' && wifiRowLabel && !onRoot) {
    const sole = uniqueNode(nodes, (node) => node.type === 'Switch');
    if (sole?.label && normalizeDashes(wifiRowLabel).startsWith(normalizeDashes(sole.label))) {
      return sole;
    }
  }
  return undefined;
}

function backButtonNode(nodes: RawSnapshotNode[]): RawSnapshotNode | undefined {
  const identified = uniqueNode(
    nodes,
    (node) => node.type === 'Button' && node.identifier === identifiers.backButton,
  );
  if (identified) return identified;
  const navBar = uniqueNode(
    nodes,
    (node) => node.type === 'NavigationBar' && node.hittable !== false && Boolean(node.label),
  );
  if (!navBar) return undefined;
  return uniqueNode(
    nodes,
    (node) =>
      node.type === 'Button' &&
      node.parentIndex === navBar.index &&
      node.hittable !== false &&
      (node.label === navBar.label || node.label === 'Cancel'),
  );
}

function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (!a || !b || !isPositiveFiniteRect(a) || !isPositiveFiniteRect(b)) return false;
  return (
    Math.abs(a.x - b.x) < 1 &&
    Math.abs(a.y - b.y) < 1 &&
    Math.abs(a.width - b.width) < 1 &&
    Math.abs(a.height - b.height) < 1
  );
}

function readSettingsTarget(
  nodes: RawSnapshotNode[],
  radio: Radio,
  wifiRowLabel: string | undefined,
): SettingsTarget | undefined {
  const control = switchNode(nodes, radio, wifiRowLabel);
  if (control) {
    const previous = switchState(control);
    return previous === undefined ? undefined : { role: 'switch', node: control, previous };
  }
  if (radio === 'wifi' && !wifiRowLabel) {
    const wifiRow = uniqueNode(nodes, (node) => node.identifier === identifiers.wifiRow);
    if (wifiRow) return { role: 'wifiRow', node: wifiRow };
  }
  if (radio === 'airplane' || !wifiRowLabel) {
    const back = backButtonNode(nodes);
    if (back) return { role: 'back', node: back };
  }
  return undefined;
}

function sameTarget(a: SettingsTarget | undefined, b: SettingsTarget | undefined): boolean {
  if (!a || !b || a.role !== b.role) return false;
  if (a.role === 'switch' && b.role === 'switch' && a.previous !== b.previous) return false;
  return (
    a.node.type === b.node.type &&
    a.node.identifier === b.node.identifier &&
    a.node.label === b.node.label &&
    sameRect(a.node.rect, b.node.rect)
  );
}

async function settleSettingsTarget(
  device: DeviceInfo,
  radio: Radio,
  send: Send,
  wifiRowLabel: string | undefined,
  previousNavBarKey: string | undefined,
  waitForNavChange: boolean,
  signal: AbortSignal | undefined,
): Promise<{
  settled: boolean;
  target: SettingsTarget | undefined;
  navBarKey: string | undefined;
}> {
  const { settled, value } = await pollUntilSettled({
    probe: async () => {
      const nodes = await settingsNodes(device, send);
      const navBar = nodes.find((node) => node.type === 'NavigationBar');
      return {
        target: readSettingsTarget(nodes, radio, wifiRowLabel),
        navBarKey: navBar?.identifier ?? navBar?.label,
      };
    },
    settled: (current, previous) => {
      if (!previous || !current.target || !sameTarget(current.target, previous.target)) {
        return false;
      }
      if (waitForNavChange && current.target.role === 'back') {
        return current.navBarKey !== previousNavBarKey;
      }
      return true;
    },
    deadline: Deadline.fromTimeoutMs(SETTLE_TIMEOUT_MS),
    intervalMs: SETTLE_INTERVAL_MS,
    signal,
  });
  return { settled, target: value.target, navBarKey: value.navBarKey };
}

async function settingsNodes(device: DeviceInfo, send: Send): Promise<RawSnapshotNode[]> {
  const snapshot = readAppleSnapshotResult(
    await send({ command: 'snapshot', appBundleId: preferences, raw: true }),
    device,
  );
  if (snapshot.systemSurface || !snapshot.nodes?.length) {
    throw new AppError('COMMAND_FAILED', 'The iPhone Settings screen could not be read.', {
      reason: IOS_RADIO_SETTINGS_REASONS.screenUnavailable.reason,
    });
  }
  return snapshot.nodes;
}

/** A switch's accessibility frame spans its row; the thumb that accepts the tap sits at its end. */
function controlPoint(rect: Rect, type: string | undefined): { x: number; y: number } {
  if (type !== 'Switch') return centerOfRect(rect);
  return {
    x: Math.round(rect.x + rect.width - rect.height / 2),
    y: Math.round(rect.y + rect.height / 2),
  };
}

async function tapControl(send: Send, node: RawSnapshotNode) {
  const rect = node.rect;
  if (node.hittable === false || !rect || !isPositiveFiniteRect(rect)) {
    throw new AppError(
      'COMMAND_FAILED',
      'The iPhone Settings control has no usable screen bounds.',
      {
        reason: IOS_RADIO_SETTINGS_REASONS.controlBoundsUnavailable.reason,
      },
    );
  }
  await send({ command: 'tap', appBundleId: preferences, ...controlPoint(rect, node.type) });
}

/**
 * Reads the requested switch after waiting for Settings transitions and top banners to settle.
 * Wi-Fi prefers its explicit identifier (`wifiSettings.powerToggle`); on iOS versions without it,
 * navigation walks back to the root screen, enters through `com.apple.settings.wifi`, and then
 * reads the sole switch whose label prefixes the tapped row's label.
 */
async function findRadioSwitch(
  device: DeviceInfo,
  radio: Radio,
  send: Send,
  signal: AbortSignal | undefined,
): Promise<RadioTarget> {
  let wifiRowLabel: string | undefined;
  let previousNavBarKey: string | undefined;
  let waitForNavChange = false;
  for (let depth = 0; depth < MAX_NAVIGATION_STEPS; depth += 1) {
    const { settled, target, navBarKey } = await settleSettingsTarget(
      device,
      radio,
      send,
      wifiRowLabel,
      previousNavBarKey,
      waitForNavChange,
      signal,
    );
    if (!target) break;
    if (target.role === 'switch') {
      if (settled || !target.node.rect || !isPositiveFiniteRect(target.node.rect)) {
        return { control: target.node, previous: target.previous, wifiRowLabel };
      }
      break;
    }
    if (!settled) break;
    previousNavBarKey = navBarKey;
    await tapControl(send, target.node);
    if (target.role === 'wifiRow') {
      wifiRowLabel = target.node.label || undefined;
      waitForNavChange = false;
      continue;
    }
    waitForNavChange = true;
  }
  throw new AppError(
    'COMMAND_FAILED',
    'Could not identify the requested switch and its value in iPhone Settings.',
    { reason: IOS_RADIO_SETTINGS_REASONS.switchUnreadable.reason, setting: radio },
  );
}

async function changeRadio(
  device: DeviceInfo,
  send: Send,
  radio: Radio,
  target: RadioTarget,
  enabled: boolean,
  signal?: AbortSignal,
) {
  await requireWiredIosConnection(device, signal);
  try {
    await tapControl(send, target.control);
    const { settled, value } = await pollUntilSettled({
      probe: async () => {
        const observed = switchNode(await settingsNodes(device, send), radio, target.wifiRowLabel);
        return observed && switchState(observed);
      },
      settled: (observed) => observed === enabled,
      deadline: Deadline.fromTimeoutMs(6000),
      intervalMs: 250,
      signal: signal,
    });
    if (!settled)
      throw new AppError(
        'COMMAND_FAILED',
        'The iPhone did not confirm the requested radio state.',
        {
          reason: IOS_RADIO_SETTINGS_REASONS.notConfirmed.reason,
          [radio === 'wifi' ? 'wifi' : 'airplaneMode']:
            value === undefined ? 'unknown' : value ? 'enabled' : 'disabled',
        },
      );
  } catch (error) {
    const failure =
      error instanceof AppError
        ? error
        : new AppError(
            'COMMAND_FAILED',
            'The iPhone radio change could not be confirmed.',
            {},
            error,
          );
    failure.details = {
      ...failure.details,
      setting: radio,
      previousState: target.previous ? 'enabled' : 'disabled',
      requested: enabled ? 'enabled' : 'disabled',
    };
    throw discloseDispatch(failure, 'unknown');
  }
}

async function sessionAppIsForeground(
  send: Send,
  sessionApp: string | undefined,
): Promise<boolean> {
  if (!sessionApp || sessionApp === preferences) return false;
  const state = await send({ command: 'appState', appBundleId: sessionApp });
  return state.applicationState === 'runningForeground';
}

/** The session app is a courtesy: a failed restore annotates the answer, it never replaces it. */
async function restoreSessionApp(
  device: DeviceInfo,
  sessionApp: string | undefined,
): Promise<string | undefined> {
  if (!sessionApp) return undefined;
  try {
    await launchCoreDeviceApp(device, sessionApp);
    return undefined;
  } catch {
    return 'Could not bring the session app back to the foreground.';
  }
}

async function applyRadio(
  device: DeviceInfo,
  radio: Radio,
  enabled: boolean,
  send: Send,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  await launchCoreDeviceApp(
    device,
    preferences,
    radio === 'wifi' ? { payloadUrl: WIFI_PAGE_URL } : {},
  );
  const target = await findRadioSwitch(device, radio, send, signal);
  if (target.previous !== enabled) {
    await changeRadio(device, send, radio, target, enabled, signal);
  }
  return {
    [radio === 'wifi' ? 'wifi' : 'airplaneMode']: enabled ? 'enabled' : 'disabled',
    previousState: target.previous ? 'enabled' : 'disabled',
  };
}

function settleRadioResult(
  result: Record<string, unknown> | undefined,
  failure: unknown,
  warning: string | undefined,
): Record<string, unknown> {
  if (failure !== undefined) {
    if (warning && failure instanceof AppError) {
      failure.details = { ...failure.details, foregroundWarning: warning };
    }
    throw failure;
  }
  if (!result) throw new Error('The iPhone radio change did not produce a result.');
  if (warning) result.warnings = [warning];
  return result;
}

async function runRadioChange(
  device: DeviceInfo,
  radio: Radio,
  enabled: boolean,
  send: Send,
  sessionApp: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  const restore = await sessionAppIsForeground(send, sessionApp);
  let result: Record<string, unknown> | undefined;
  let failure: unknown;
  try {
    result = await applyRadio(device, radio, enabled, send, signal);
  } catch (error) {
    failure = error;
  }
  const warning = restore ? await restoreSessionApp(device, sessionApp) : undefined;
  return settleRadioResult(result, failure, warning);
}

export async function setIphoneRadio(
  device: DeviceInfo,
  radio: Radio,
  enabled: boolean,
  sessionApp: string | undefined,
  options: AppleRunnerCommandOptions,
): Promise<Record<string, unknown>> {
  return await withKeyedLock(
    radioLocks,
    device.id,
    async () => {
      await requireWiredIosConnection(device, options.signal);
      const send: Send = (command) => runAppleRunnerCommand(device, command, options);
      return await runRadioChange(device, radio, enabled, send, sessionApp, options.signal);
    },
    options.signal,
  );
}
