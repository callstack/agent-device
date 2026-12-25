import { getRequestSignal } from '@agent-device/host-kit/request';
import { getDiagnosticsMeta } from '@agent-device/host-kit/diagnostics';
import { ownedApksimControl } from './apksim/owner.ts';
import { apksimInstance, instanceRoot } from './apksim/control.ts';
import { apksimProcesses } from './apksim/lifecycle.ts';
import { parseViews, readApksimState, readDisplay } from './apksim/views.ts';
import type {
  AndroidBlockingDialogFocus,
  AndroidBlockingDialogObservation,
  AndroidObservationAdapter,
  AndroidObservationHost,
} from '@agent-device/contracts/android-observation';
import type { AppStateRuntimeResult } from '@agent-device/contracts/app-state-runtime';
import { isAndroidAppSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { isCommandTimeoutError } from '@agent-device/host-kit/command';
import { Deadline } from '@agent-device/host-kit/retry';
import { deviceShellArgv } from '@agent-device/kernel/device-shell';
import { AppError } from '@agent-device/kernel/errors';
import {
  ANDROID_FOCUS_MARKERS,
  ANDROID_FOCUSED_WINDOW_MARKER,
  ANDROID_RESUMED_ACTIVITY_DUMPS,
  ANDROID_WINDOW_FOCUS_DUMPS,
  clearAndroidBlockingDialogObservation,
  parseAndroidComponent,
  parseAndroidDisplaySize,
  parseAndroidProcessRecords,
  readAndroidBlockingDialogFocus,
  resolveAndroidProcessOwner,
} from './app-parsers.ts';

const PROCESS_DUMP: readonly string[] = ['dumpsys', 'activity', 'processes'];
const FOCUS_LINE = new RegExp(
  `(?:${ANDROID_FOCUS_MARKERS.map(escapeRegExp).join('|')})(.*)$`,
  'gm',
);
const PERMISSION_PACKAGES = new Set([
  'com.android.permissioncontroller',
  'com.google.android.permissioncontroller',
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
]);

const DUMP_OBSERVATION_BUDGET_MS = 10_000;

type Question = 'foreground' | 'blockingDialog';
type DumpReader = (words: readonly string[]) => Promise<string>;
const everAnswered = new Map<string, Map<string, boolean>>();

function simulatorControl(device: DeviceInfo) {
  const instance = isAndroidAppSimulator(device) && apksimInstance(device.id);
  if (!instance) return undefined;
  const control = ownedApksimControl(instanceRoot(instance), () =>
    apksimProcesses().attachment(instance),
  );
  const request = getRequestSignal(getDiagnosticsMeta().requestId);
  return (command: string) => {
    const timeout = AbortSignal.timeout(DUMP_OBSERVATION_BUDGET_MS);
    return control(command, request ? AbortSignal.any([request, timeout]) : timeout);
  };
}

export function createAndroidObservationAdapter(
  host: AndroidObservationHost,
): AndroidObservationAdapter {
  return Object.freeze({
    async readAppState(device, signal) {
      const control = simulatorControl(device);
      if (!control) return await readAppState(device, createDumpReader(host, device, signal));
      return await readApksimState(control);
    },
    readBlockingDialog: async (device) =>
      simulatorControl(device) ? { status: 'unknown' } : await observeBlockingDialog(host, device),
    async readAppFocus(device, appBundleId, options = {}) {
      const control = simulatorControl(device);
      if (control) return (await readApksimState(control)).package === appBundleId;
      const { runAndroidAutomationHelper } = await import('./automation-helper.ts');
      const focus = await runAndroidAutomationHelper(device, { action: 'focus' });
      if (focus?.focusedPackage === appBundleId && focus.windowType === '1') return true;
      const read = createDumpReader(host, device);
      if (options.requireNoBlockingDialog) {
        const observation = await readBlockingDialog(host, device, read);
        if (observation.status === 'dialog') return false;
      }
      return (await readAppState(device, read)).package === appBundleId;
    },
    async readSnapshotNodes(device, options) {
      const control = simulatorControl(device);
      return control
        ? parseViews(await control('dump-views')).snapshot.nodes
        : await host.readSnapshotNodes(device, options);
    },
    async tap(device, x, y) {
      const control = simulatorControl(device);
      if (control) {
        await control('input tap ' + Math.round(x) + ' ' + Math.round(y));
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return await host.runAdb(
        device,
        deviceShellArgv('adb', 'shell', [
          'input',
          'tap',
          String(Math.round(x)),
          String(Math.round(y)),
        ]),
        { allowFailure: true },
      );
    },
    async openApp(device, appBundleId) {
      if (simulatorControl(device))
        throw new AppError('UNSUPPORTED_OPERATION', 'apksim has no system dialog recovery.');
      await host.openApp(device, appBundleId);
    },
    async readScreenSize(device) {
      const control = simulatorControl(device);
      if (control) return (await readDisplay(control)).viewport;
      const result = await host.runAdb(
        device,
        deviceShellArgv('adb', 'shell', ['dumpsys', 'window', 'displays']),
        { timeoutMs: DUMP_OBSERVATION_BUDGET_MS },
      );
      const size = parseAndroidDisplaySize(result.stdout);
      if (!size) throw new AppError('COMMAND_FAILED', 'Unable to read screen size');
      return size;
    },
    async isPermissionPackage(packageName) {
      return PERMISSION_PACKAGES.has(packageName);
    },
  });
}

/**
 * Every variant one observation reads shares a single {@link DUMP_OBSERVATION_BUDGET_MS} budget,
 * counted from its first dump read, so an observation costs at most one bound however many
 * variants it walks. A read that times out or finds the budget spent is an unanswered read, like
 * one that printed nothing: the observation reports `unknown` and never refuses the command.
 */
function createDumpReader(
  host: AndroidObservationHost,
  device: DeviceInfo,
  signal?: AbortSignal,
): DumpReader {
  const dumps = new Map<string, Promise<string>>();
  let deadline: Deadline | undefined;
  return (words) => {
    signal?.throwIfAborted();
    const key = words.join(' ');
    const cached = dumps.get(key);
    if (cached) return cached;
    deadline ??= Deadline.fromTimeoutMs(DUMP_OBSERVATION_BUDGET_MS);
    const pending = readDump(words, key, deadline);
    dumps.set(key, pending);
    return pending;
  };

  async function readDump(
    words: readonly string[],
    key: string,
    budget: Deadline,
  ): Promise<string> {
    try {
      let text: string | undefined;
      if (key === 'dumpsys window displays') {
        text = await readHelperWindowDisplays(device, budget, signal);
        signal?.throwIfAborted();
      }
      if (text === undefined || !hasSettledWindowFocus(text)) {
        const remainingMs = budget.remainingMs();
        if (remainingMs <= 0) return '';
        const result = await host.runAdb(device, deviceShellArgv('adb', 'shell', words), {
          allowFailure: true,
          timeoutMs: remainingMs,
          ...(signal ? { signal } : {}),
        });
        signal?.throwIfAborted();
        text = result.stdout;
      }
      recordSections(device, key, text);
      return text;
    } catch (error) {
      signal?.throwIfAborted();
      if (!isCommandTimeoutError(error)) throw error;
      return '';
    }
  }
}

async function readHelperWindowDisplays(
  device: DeviceInfo,
  budget: Deadline,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const { runAndroidAutomationHelper } = await import('./automation-helper.ts');
    const timeoutMs = budget.remainingMs();
    if (timeoutMs <= 0) return undefined;
    return await runAndroidAutomationHelper(device, {
      action: 'window-displays',
      timeoutMs,
      signal,
    });
  } catch {
    // Session admission and artifact lookup can fail before the helper command starts.
    signal?.throwIfAborted();
    return undefined;
  }
}

// During a launch Android can still report the old window and focused app after placing
// the new activity on top. Keep the host read when the faster dump cannot rule this out.
function hasSettledWindowFocus(text: string): boolean {
  const first = text.matchAll(FOCUS_LINE).next().value;
  if (!first?.[0].startsWith(ANDROID_FOCUSED_WINDOW_MARKER)) return false;
  const window = parseAndroidComponent(first[1]?.split('}', 1)[0] ?? '');
  if (!window) return false;
  const focused = /^[ \t]*mFocusedApp=(ActivityRecord\{[^}\r\n]+\})/m.exec(text)?.[1];
  const top = /^[ \t]*\* (ActivityRecord\{[^}\r\n]+\})/m.exec(text)?.[1];
  if (!focused || focused !== top) return false;
  const activity = parseAndroidComponent(focused);
  if (activity?.package !== window.package) return false;
  const fullName = (name: string) => (name.startsWith('.') ? window.package + name : name);
  return fullName(window.activity) === fullName(activity.activity);
}

async function readAppState(device: DeviceInfo, read: DumpReader): Promise<AppStateRuntimeResult> {
  for (const args of orderedDumps(device, 'foreground')) {
    const state = parseForeground(await read(args));
    if (state) return state;
  }
  return {};
}

async function readBlockingDialog(
  host: AndroidObservationHost,
  device: DeviceInfo,
  read: DumpReader = createDumpReader(host, device),
): Promise<AndroidBlockingDialogObservation> {
  const { runAndroidAutomationHelper } = await import('./automation-helper.ts');
  const focus = await runAndroidAutomationHelper(device, { action: 'focus' });
  if (focus?.windowType === '1' && focus.focusedPackage && focus.focusedPackage !== 'android') {
    return clearAndroidBlockingDialogObservation(focus.focusedPackage);
  }
  for (const args of orderedDumps(device, 'blockingDialog')) {
    const parsed = readAndroidBlockingDialogFocus(await read(args));
    if (parsed.focus) return { status: 'dialog', focus: parsed.focus };
    if (parsed.focusObserved) return clearAndroidBlockingDialogObservation(parsed.focusedPackage);
  }
  return { status: 'unknown' };
}

/**
 * The blocking-dialog observation the daemon guard acts on. A dialog names the not-responding
 * process, so its owning package is resolved here.
 */
async function observeBlockingDialog(
  host: AndroidObservationHost,
  device: DeviceInfo,
): Promise<AndroidBlockingDialogObservation> {
  const read = createDumpReader(host, device);
  const observation = await readBlockingDialog(host, device, read);
  if (observation.status === 'dialog') {
    return { status: 'dialog', focus: await withProcessOwner(observation.focus, read) };
  }
  return observation;
}

async function withProcessOwner(
  focus: AndroidBlockingDialogFocus,
  read: DumpReader,
): Promise<AndroidBlockingDialogFocus> {
  if (!focus.process) return focus;
  const owner = resolveAndroidProcessOwner(
    parseAndroidProcessRecords(await read(PROCESS_DUMP)),
    focus.process,
  );
  return owner ? { ...focus, package: owner } : focus;
}

function orderedDumps(device: DeviceInfo, question: Question): readonly (readonly string[])[] {
  const tiers: readonly (readonly (readonly string[])[])[] =
    question === 'foreground'
      ? [ANDROID_WINDOW_FOCUS_DUMPS, ANDROID_RESUMED_ACTIVITY_DUMPS]
      : [ANDROID_WINDOW_FOCUS_DUMPS];
  const memo = everAnswered.get(device.id);
  return tiers.flatMap((tier) => {
    if (!memo) return tier;
    const demoted = (args: readonly string[]) =>
      memo.get(`${question} ${args.join(' ')}`) === false;
    const promoted = tier.filter((args) => !demoted(args));
    return promoted.length === 0 || promoted.length === tier.length
      ? tier
      : [...promoted, ...tier.filter(demoted)];
  });
}

function recordSections(device: DeviceInfo, key: string, text: string): void {
  if (!text) return;
  const memo = everAnswered.get(device.id) ?? new Map<string, boolean>();
  preservePositiveMemo(memo, `foreground ${key}`, markerPattern(ANDROID_FOCUS_MARKERS).test(text));
  preservePositiveMemo(
    memo,
    `blockingDialog ${key}`,
    markerPattern([ANDROID_FOCUSED_WINDOW_MARKER]).test(text),
  );
  everAnswered.set(device.id, memo);
}

function preservePositiveMemo(memo: Map<string, boolean>, key: string, answered: boolean): void {
  if (memo.get(key) !== true) memo.set(key, answered);
}

function parseForeground(text: string): AppStateRuntimeResult | null {
  for (const match of text.matchAll(FOCUS_LINE)) {
    const component = parseAndroidComponent(match[1] ?? '');
    if (component) return component;
  }
  return null;
}

function markerPattern(markers: readonly string[]): RegExp {
  return new RegExp(markers.map(escapeRegExp).join('|'));
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}
