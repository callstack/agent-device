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
type ScrollDirection = 'up' | 'down';
type RadioTarget = {
  control: RawSnapshotNode;
  previous: boolean;
  allowUnidentifiedWifi: boolean;
};
type SettingsStep =
  | { kind: 'switch'; control: RawSnapshotNode; previous: boolean }
  | { kind: 'scroll'; direction: ScrollDirection; target: RawSnapshotNode }
  | { kind: 'navigate'; target: RawSnapshotNode; entersWifi: boolean }
  | { kind: 'unreadable' };

const preferences = 'com.apple.Preferences';
const WIFI_PAGE_URL = 'prefs:root=WIFI';
const MAX_NAVIGATION_STEPS = 6;
const MAX_SETTLE_POLLS = 8;
const SETTLE_TIMEOUT_MS = 4500;
const SETTLE_INTERVAL_MS = 200;
const SCROLL_AMOUNT = 0.6;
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

function switchNode(
  nodes: RawSnapshotNode[],
  radio: Radio,
  allowUnidentifiedWifi = false,
): RawSnapshotNode | undefined {
  const identified = uniqueNode(nodes, (node) => radioSwitch(node, radio));
  if (identified) return identified;
  const onRoot = nodes.some(
    (node) =>
      node.identifier === identifiers.wifiRow || node.identifier === identifiers.airplaneSwitch,
  );
  if (radio === 'wifi' && allowUnidentifiedWifi && !onRoot) {
    return uniqueNode(nodes, (node) => node.type === 'Switch');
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
      node.label === navBar.label,
  );
}

type SettledScreen = {
  step: SettingsStep;
  navBarId: string | undefined;
};

function sameControlIdentity(a: RawSnapshotNode, b: RawSnapshotNode): boolean {
  return a.type === b.type && a.identifier === b.identifier && a.label === b.label;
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

function scrollStepFor(
  nodes: RawSnapshotNode[],
  target: RawSnapshotNode,
): SettingsStep | undefined {
  if (
    target.hittable !== false ||
    target.enabled === false ||
    !target.rect ||
    !isPositiveFiniteRect(target.rect)
  ) {
    return undefined;
  }
  const navBar = nodes.find((node) => node.type === 'NavigationBar')?.rect;
  const topEdge = navBar && isPositiveFiniteRect(navBar) ? navBar.y + navBar.height : 0;
  if (target.rect.y < topEdge) return { kind: 'scroll', direction: 'up', target };
  const appRect = nodes.find((node) => node.type === 'Application')?.rect;
  if (appRect && isPositiveFiniteRect(appRect)) {
    const bottomEdge = appRect.y + appRect.height;
    if (target.rect.y + target.rect.height > bottomEdge) {
      return { kind: 'scroll', direction: 'down', target };
    }
  }
  return undefined;
}

function navigationStep(
  nodes: RawSnapshotNode[],
  radio: Radio,
  allowUnidentifiedWifi: boolean,
): SettingsStep {
  if (radio === 'wifi') {
    const wifiRow = uniqueNode(nodes, (node) => node.identifier === identifiers.wifiRow);
    if (wifiRow) {
      return (
        scrollStepFor(nodes, wifiRow) ??
        (wifiRow.hittable === false
          ? { kind: 'unreadable' }
          : { kind: 'navigate', target: wifiRow, entersWifi: true })
      );
    }
  }
  if (radio === 'airplane' || !allowUnidentifiedWifi) {
    const back = backButtonNode(nodes);
    if (back) return { kind: 'navigate', target: back, entersWifi: false };
  }
  return { kind: 'unreadable' };
}

function inspectSettingsScreen(
  nodes: RawSnapshotNode[],
  radio: Radio,
  allowUnidentifiedWifi: boolean,
): SettingsStep {
  const control = switchNode(nodes, radio, allowUnidentifiedWifi);
  if (!control) return navigationStep(nodes, radio, allowUnidentifiedWifi);
  const scroll = scrollStepFor(nodes, control);
  if (scroll) return scroll;
  const previous = switchState(control);
  return previous === undefined ? { kind: 'unreadable' } : { kind: 'switch', control, previous };
}

function sameStep(current: SettingsStep, previous: SettingsStep): boolean {
  if (current.kind === 'unreadable' || current.kind !== previous.kind) return false;
  if (current.kind === 'switch' && previous.kind === 'switch') {
    return (
      current.previous === previous.previous &&
      sameControlIdentity(current.control, previous.control) &&
      sameRect(current.control.rect, previous.control.rect)
    );
  }
  if (current.kind === 'navigate' && previous.kind === 'navigate') {
    return (
      current.entersWifi === previous.entersWifi &&
      sameControlIdentity(current.target, previous.target) &&
      sameRect(current.target.rect, previous.target.rect)
    );
  }
  if (current.kind === 'scroll' && previous.kind === 'scroll') {
    return (
      current.direction === previous.direction &&
      sameControlIdentity(current.target, previous.target) &&
      sameRect(current.target.rect, previous.target.rect)
    );
  }
  return false;
}

function sameDispatchedScreen(
  current: SettledScreen,
  dispatched: SettledScreen | undefined,
): boolean {
  if (!dispatched || !sameStep(current.step, dispatched.step)) return false;
  if (current.step.kind === 'navigate' && !current.step.entersWifi) {
    return current.navBarId === dispatched.navBarId;
  }
  return true;
}

async function settleSettingsStep(
  device: DeviceInfo,
  radio: Radio,
  send: Send,
  allowUnidentifiedWifi: boolean,
  lastDispatched: SettledScreen | undefined,
  signal: AbortSignal | undefined,
): Promise<{ confirmed: boolean; screen: SettledScreen }> {
  let polls = 0;
  let confirmed = false;
  const { value } = await pollUntilSettled({
    probe: async () => {
      polls += 1;
      const nodes = await settingsNodes(device, send);
      return {
        step: inspectSettingsScreen(nodes, radio, allowUnidentifiedWifi),
        navBarId: nodes.find((node) => node.type === 'NavigationBar')?.identifier,
      };
    },
    settled: (current, previous) => {
      confirmed =
        previous !== undefined &&
        sameStep(current.step, previous.step) &&
        !sameDispatchedScreen(current, lastDispatched);
      return confirmed || polls >= MAX_SETTLE_POLLS;
    },
    deadline: Deadline.fromTimeoutMs(SETTLE_TIMEOUT_MS),
    intervalMs: SETTLE_INTERVAL_MS,
    signal,
  });
  return { confirmed, screen: value };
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
 * reads the sole switch on that pushed page.
 */
async function findRadioSwitch(
  device: DeviceInfo,
  radio: Radio,
  send: Send,
  signal: AbortSignal | undefined,
): Promise<RadioTarget> {
  let allowUnidentifiedWifi = false;
  let lastDispatched: SettledScreen | undefined;
  for (let depth = 0; depth < MAX_NAVIGATION_STEPS; depth += 1) {
    const { confirmed, screen } = await settleSettingsStep(
      device,
      radio,
      send,
      allowUnidentifiedWifi,
      lastDispatched,
      signal,
    );
    const { step } = screen;
    if (step.kind === 'switch') {
      if (confirmed || !step.control.rect || !isPositiveFiniteRect(step.control.rect)) {
        return { control: step.control, previous: step.previous, allowUnidentifiedWifi };
      }
      break;
    }
    if (!confirmed || step.kind === 'unreadable') break;
    lastDispatched = screen;
    if (step.kind === 'scroll') {
      await send({
        command: 'scroll',
        appBundleId: preferences,
        direction: step.direction,
        amount: SCROLL_AMOUNT,
      });
      continue;
    }
    await tapControl(send, step.target);
    allowUnidentifiedWifi = step.entersWifi;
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
        const observed = switchNode(
          await settingsNodes(device, send),
          radio,
          target.allowUnidentifiedWifi,
        );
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
