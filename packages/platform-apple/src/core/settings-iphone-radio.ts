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
const preferences = 'com.apple.Preferences';
const WIFI_PAGE_URL = 'prefs:root=WIFI';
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

function switchNode(nodes: RawSnapshotNode[], radio: Radio): RawSnapshotNode | undefined {
  return uniqueNode(nodes, (node) => radioSwitch(node, radio));
}

function navigationTarget(nodes: RawSnapshotNode[], radio: Radio): RawSnapshotNode | undefined {
  return uniqueNode(nodes, (node) =>
    radio === 'wifi'
      ? node.identifier === identifiers.wifiRow && node.hittable !== false
      : node.type === 'Button' && node.identifier === identifiers.backButton,
  );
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
 * Reads the requested switch. Wi-Fi opens on its own page; a device that ignores that deep link
 * falls back to tapping the identified Wi-Fi row. Airplane Mode lives on the root page, so a
 * Settings screen left on a sub-page walks back through the identified back button.
 */
async function findRadioSwitch(device: DeviceInfo, radio: Radio, send: Send) {
  for (let depth = 0; depth < 4; depth += 1) {
    const nodes = await settingsNodes(device, send);
    const control = switchNode(nodes, radio);
    const previous = control ? switchState(control) : undefined;
    if (control && previous !== undefined) return { control, previous };
    const target = navigationTarget(nodes, radio);
    if (!target) break;
    await tapControl(send, target);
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
  control: RawSnapshotNode,
  enabled: boolean,
  previous: boolean,
  signal?: AbortSignal,
) {
  await requireWiredIosConnection(device, signal);
  try {
    await tapControl(send, control);
    const { settled, value } = await pollUntilSettled({
      probe: async () => {
        const observed = switchNode(await settingsNodes(device, send), radio);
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
      previousState: previous ? 'enabled' : 'disabled',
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
  const { control, previous } = await findRadioSwitch(device, radio, send);
  if (previous !== enabled) {
    await changeRadio(device, send, radio, control, enabled, previous, signal);
  }
  return {
    [radio === 'wifi' ? 'wifi' : 'airplaneMode']: enabled ? 'enabled' : 'disabled',
    previousState: previous ? 'enabled' : 'disabled',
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
