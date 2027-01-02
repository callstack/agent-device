import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type {
  AndroidAdbProcess,
  AndroidAdbProvider,
} from '@agent-device/platform-android/mechanics';
import type { CreateDaemonCommandSurface } from '@agent-device/contracts/daemon-command-surface';
import type { DeviceInventoryRequest } from '@agent-device/device-selection/dispatch-resolve';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { ANDROID_IME_HELPER_FIXTURE_ARTIFACT } from '../../../src/__tests__/test-utils/android-ime-helper.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  androidSnapshotHelperOutput,
} from '../../../src/__tests__/test-utils/android-snapshot-helper.ts';
import { runCmd, runCmdBackground } from '@agent-device/host-kit/command';
import { resetAndroidSnapshotHelperInstallCache } from '@agent-device/platform-android/mechanics';
import { validPng } from './assertions.ts';
import { PROVIDER_SCENARIO_ANDROID } from './fixtures.ts';
import {
  androidImeBroadcastAckResult,
  androidImeLifecycleAdbResult,
  createAndroidProviderShellState,
  type AndroidProviderShellState,
  updateAndroidProviderImeShellState,
} from './android-ime-lifecycle-world.ts';
import { unexpectedProviderCall } from './providers.ts';
import {
  createProviderScenarioHarness,
  restoreEnv,
  type ProviderScenarioHarness,
} from './harness.ts';

type AndroidSettingsWorld = {
  daemon: ProviderScenarioHarness;
  adbCalls: string[][];
  textInjectionCalls: Array<{
    action: 'type' | 'fill';
    text: string;
    delayMs?: number;
    target?: { x: number; y: number };
  }>;
  touchInjectionCalls: NonNullable<AndroidAdbProvider['touch']> extends (
    request: infer TRequest,
  ) => unknown
    ? TRequest[]
    : never;
  gestureViewportCalls: number;
  inventoryRequests: DeviceInventoryRequest[];
  apkInstallCalls: Array<{ apkPath: string; replace?: boolean }>;
  bundleInstallCalls: Array<{ bundlePath: string; mode: string }>;
  spawnedLogcat: AndroidAdbProcess[];
  tempRoot: string;
  apkPath: string;
  aabPath: string;
  manifestApkPath: string;
  selection: { platform: 'android'; serial: string };
  assertNoHostAdbCalls: () => void;
  close: () => Promise<void>;
};

export async function createAndroidSettingsWorld(options?: {
  device?: DeviceInfo;
  nativeTextInjection?: boolean;
  onTextInjection?: (request: AndroidSettingsWorld['textInjectionCalls'][number]) => void;
  snapshotXml?: () => string;
  dumpsysWindow?: () => string;
  onAdbExec?: (args: readonly string[]) => void | AndroidAdbResult;
  /**
   * The command surface the daemon builds per request. A scenario that must price a wait under a
   * virtual clock injects one that carries it, the way `android-find.test.ts` does; without it the
   * daemon composes the production surface on real time.
   */
  createCommandSurface?: CreateDaemonCommandSurface;
}): Promise<AndroidSettingsWorld> {
  // The world's helper version probe always reports no helper, so no install may be remembered
  // from an earlier world on the same serial.
  resetAndroidSnapshotHelperInstallCache();
  const hostAdbGuard = installFakeHostAdbGuard();
  const adbCalls: string[][] = [];
  const textInjectionCalls: AndroidSettingsWorld['textInjectionCalls'] = [];
  const touchInjectionCalls: AndroidSettingsWorld['touchInjectionCalls'] = [];
  let gestureViewportCalls = 0;
  const inventoryRequests: DeviceInventoryRequest[] = [];
  const apkInstallCalls: Array<{ apkPath: string; replace?: boolean }> = [];
  const bundleInstallCalls: Array<{ bundlePath: string; mode: string }> = [];
  const shellState = createAndroidProviderShellState();
  const appState = createAndroidProviderAppState();
  const spawnedLogcat: AndroidAdbProcess[] = [];
  const device = options?.device ?? PROVIDER_SCENARIO_ANDROID;
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'agent-device-provider-scenario-android-deploy-'),
  );
  const apkPath = path.join(tempRoot, 'Demo.apk');
  const aabPath = path.join(tempRoot, 'Demo.aab');
  const logcatProcessPath = createScriptedLogcatExecutable(tempRoot);
  fs.writeFileSync(apkPath, 'placeholder apk');
  fs.writeFileSync(aabPath, 'placeholder aab');
  const manifestApkPath = await createAndroidManifestApk(tempRoot, {
    fileName: 'ManifestDemo.apk',
    packageName: 'io.example.demo_manifest',
  });
  const adbProvider: AndroidAdbProvider = {
    snapshotHelperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    imeHelperArtifact: ANDROID_IME_HELPER_FIXTURE_ARTIFACT,
    gestureViewport: async () => {
      gestureViewportCalls += 1;
      return { x: 0, y: 0, width: 390, height: 600 };
    },
    exec: async (received) => {
      const args = [...received];
      adbCalls.push(args);
      const override = options?.onAdbExec?.([...args]);
      if (override) return override;
      updateAndroidProviderShellState(args, shellState);
      const stateResult = updateAndroidProviderAppState(args, appState);
      if (stateResult) return stateResult;
      const mutationResult =
        androidImeBroadcastAckResult(args, shellState.clipboardText) ??
        androidDeviceMutationAdbResult(args);
      if (mutationResult) return mutationResult;
      const heapResult = androidHeapDumpAdbResult(args);
      if (heapResult) return heapResult;
      return respondToAndroidSettingsAdbCommand(
        args,
        shellState.searchText,
        shellState.clipboardText,
        {
          ime: shellState,
          snapshotXml: options?.snapshotXml,
          dumpsysWindow:
            options?.dumpsysWindow ?? (() => androidForegroundWindowDump(appState.foreground)),
          pidof: (packageName) => androidPidofResult(appState, packageName),
        },
      );
    },
    touch: async (request) => {
      touchInjectionCalls.push({ ...request });
      return { backend: 'provider-native-touch' };
    },
    install: async (apk, options) => {
      apkInstallCalls.push({ apkPath: apk, replace: options?.replace });
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    installBundle: async (bundlePath, bundleOptions) => {
      bundleInstallCalls.push({ bundlePath, mode: bundleOptions.mode });
    },
    spawn: (args) => {
      if (!args.includes('logcat')) return makeMockAdbProcess(args);
      const child = makeScriptedLogcatProcess(logcatProcessPath, args);
      spawnedLogcat.push(child);
      return child;
    },
  };
  if (options?.nativeTextInjection) {
    adbProvider.text = async (request) => {
      options.onTextInjection?.(request);
      textInjectionCalls.push({ ...request });
      shellState.searchText = request.text;
    };
  }
  const daemon = await createProviderScenarioHarness({
    env: {
      AGENT_DEVICE_ANDROID_APP_EVENT_URL_TEMPLATE:
        'demo://agent-device/event?name={event}&payload={payload}&platform={platform}',
    },
    androidAdbProvider: () => adbProvider,
    ...(options?.createCommandSurface
      ? { createCommandSurface: options.createCommandSurface }
      : {}),
    deviceInventoryProvider: async (request) => {
      inventoryRequests.push({ ...request });
      return [device];
    },
  });

  let closed = false;
  return {
    daemon,
    adbCalls,
    textInjectionCalls,
    touchInjectionCalls,
    get gestureViewportCalls() {
      return gestureViewportCalls;
    },
    inventoryRequests,
    apkInstallCalls,
    bundleInstallCalls,
    spawnedLogcat,
    tempRoot,
    apkPath,
    aabPath,
    manifestApkPath,
    selection: { platform: 'android', serial: device.id },
    assertNoHostAdbCalls: () => {
      assert.deepEqual(readHostAdbCalls(hostAdbGuard.argsLogPath), []);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      hostAdbGuard.restore();
      for (const child of spawnedLogcat) {
        if (!child.killed && typeof child.exitCode !== 'number') child.kill('SIGKILL');
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
      await daemon.close();
    },
  };
}

function androidHeapDumpAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (args.slice(0, 4).join(' ') === 'shell am dumpheap com.example.demo') {
    return { stdout: 'Dumping Java heap\n', stderr: '', exitCode: 0 };
  }
  if (args[0] === 'pull' && args[1]?.endsWith('.hprof') && args[2]) {
    fs.mkdirSync(path.dirname(args[2]), { recursive: true });
    fs.writeFileSync(args[2], 'provider-hprof-bytes');
    return { stdout: `${args[1]}: 1 file pulled\n`, stderr: '', exitCode: 0 };
  }
  return undefined;
}

async function createAndroidManifestApk(
  tempRoot: string,
  options: { fileName: string; packageName: string },
): Promise<string> {
  const manifestDir = path.join(tempRoot, `${options.fileName}-payload`);
  await fs.promises.mkdir(manifestDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(manifestDir, 'AndroidManifest.xml'),
    `<manifest package="${options.packageName}" xmlns:android="http://schemas.android.com/apk/res/android" />`,
    'utf8',
  );
  const apkPath = path.join(tempRoot, options.fileName);
  const result = await runCmd('zip', ['-q', apkPath, 'AndroidManifest.xml'], {
    cwd: manifestDir,
    allowFailure: true,
  });
  assert.equal(result.exitCode, 0, `zip failed creating ${options.fileName}: ${result.stderr}`);
  return apkPath;
}

export function respondToAndroidSettingsAdbCommand(
  args: string[],
  searchText: string,
  clipboardText: string,
  options: {
    ime?: AndroidProviderShellState;
    snapshotXml?: () => string;
    dumpsysWindow?: () => string;
    pidof?: (packageName: string) => AndroidAdbResult | undefined;
  },
): { stdout: string; stderr: string; exitCode: number; stdoutBuffer?: Buffer } {
  const key = args.join(' ');
  const result =
    androidDisplayRotationAdbResult(key, options.ime) ??
    androidDeviceAvailabilityAdbResult(key, args, options.pidof) ??
    androidImeLifecycleAdbResult(key, args, options.ime) ??
    androidClipboardAdbResult(key, clipboardText) ??
    androidMetricsAdbResult(key) ??
    androidPackageAdbResult(key, args, options.dumpsysWindow) ??
    androidCaptureAdbResult(key, searchText, options.snapshotXml);
  return result ?? unexpectedProviderCall('Android', args);
}

type AndroidAdbResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
  stdoutBuffer?: Buffer;
};

const ANDROID_CLIPBOARD_SET_TEXT_PREFIX = ['shell', 'cmd', 'clipboard', 'set', 'text'];

function updateAndroidProviderShellState(
  args: readonly string[],
  state: AndroidProviderShellState,
): void {
  if (argsStartWith(args, ['shell', 'settings', 'put', 'system', 'user_rotation'])) {
    state.userRotation = String(args[5] ?? '0');
    return;
  }
  if (args[0] === 'shell' && args[1] === 'input' && args[2] === 'text') {
    state.searchText = String(args[3] ?? '').replaceAll('%s', ' ');
    return;
  }
  if (argsStartWith(args, ANDROID_CLIPBOARD_SET_TEXT_PREFIX)) {
    state.clipboardText = unquoteAndroidShellArg(
      String(args[ANDROID_CLIPBOARD_SET_TEXT_PREFIX.length] ?? ''),
    );
    return;
  }
  updateAndroidProviderImeShellState(args, state);
}

function argsStartWith(args: readonly string[], prefix: string[]): boolean {
  return prefix.every((value, index) => args[index] === value);
}

// The real device shell unwraps a single-quoted argument (and collapses the
// `'\''` escape back to `'`) before `cmd` ever sees it, so this harness has
// to mirror that unwrap to keep modelling what the device actually receives
// — the inverse of the quoting in @agent-device/host-kit/command.
function unquoteAndroidShellArg(value: string): string {
  if (!value.startsWith("'") || !value.endsWith("'") || value.length < 2) return value;
  return value.slice(1, -1).replaceAll(String.raw`'\''`, "'");
}

function androidDeviceAvailabilityAdbResult(
  key: string,
  args: string[],
  pidof?: (packageName: string) => AndroidAdbResult | undefined,
): AndroidAdbResult | undefined {
  if (key === 'shell getprop sys.boot_completed') {
    return { stdout: '1\n', stderr: '', exitCode: 0 };
  }
  if (key === 'get-state') {
    return { stdout: '', stderr: 'adb: no devices/emulators found', exitCode: 1 };
  }
  if (key === 'emu kill') {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  if (key === 'shell dumpsys input_method') {
    return { stdout: 'mInputShown=false inputType=0x1\n', stderr: '', exitCode: 0 };
  }
  if (args[0] === 'shell' && args[1] === 'pidof' && args[2]) {
    return pidof?.(args[2]) ?? { stdout: '4242\n', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidClipboardAdbResult(
  key: string,
  clipboardText: string,
): AndroidAdbResult | undefined {
  if (key === 'shell cmd clipboard get text') {
    return { stdout: `clipboard text: ${clipboardText}\n`, stderr: '', exitCode: 0 };
  }
  return undefined;
}

type AndroidProviderAppState = {
  foreground: string | null;
  runningPackages: Set<string>;
};

function createAndroidProviderAppState(): AndroidProviderAppState {
  return {
    foreground: 'com.android.settings/.Settings',
    runningPackages: new Set(['com.android.settings', 'com.example.demo']),
  };
}

function updateAndroidProviderAppState(
  args: string[],
  state: AndroidProviderAppState,
): AndroidAdbResult | undefined {
  if (args[0] !== 'shell' || args[1] !== 'am') return undefined;
  return stopAndroidProviderApp(args, state) ?? startAndroidProviderApp(args, state);
}

function stopAndroidProviderApp(
  args: string[],
  state: AndroidProviderAppState,
): AndroidAdbResult | undefined {
  if (args[2] !== 'force-stop' || !args[3]) return undefined;
  const packageName = args[3];
  state.runningPackages.delete(packageName);
  if (state.foreground?.startsWith(`${packageName}/`)) {
    state.foreground = null;
  }
  return { stdout: '', stderr: '', exitCode: 0 };
}

function startAndroidProviderApp(
  args: string[],
  state: AndroidProviderAppState,
): AndroidAdbResult | undefined {
  if (args[2] !== 'start' && args[2] !== 'start-activity') return undefined;

  const componentIndex = args.indexOf('-n');
  const component = componentIndex >= 0 ? args[componentIndex + 1] : undefined;
  if (component) {
    foregroundAndroidComponent(state, component);
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  if (args.includes('android.settings.SETTINGS')) {
    foregroundAndroidComponent(state, 'com.android.settings/.Settings');
  }
  return { stdout: '', stderr: '', exitCode: 0 };
}

function androidDeviceMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  return (
    androidAppMutationAdbResult(args) ??
    androidInputMutationAdbResult(args) ??
    androidScreenshotDemoAdbResult(args) ??
    androidSettingsMutationAdbResult(args)
  );
}

function androidAppMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (args[0] === 'uninstall' && args.length === 2) {
    return { stdout: 'Success\n', stderr: '', exitCode: 0 };
  }
  if (
    args[0] === 'shell' &&
    args[1] === 'am' &&
    args[2] === 'broadcast' &&
    args.includes('-a') &&
    args.includes('-p')
  ) {
    return { stdout: 'Broadcast completed: result=0\n', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidInputMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  return (
    androidShellInputAdbResult(args) ??
    androidClipboardMutationAdbResult(args) ??
    androidDoctorProbeAdbResult(args)
  );
}

function androidShellInputAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (
    args[0] === 'shell' &&
    args[1] === 'input' &&
    (args[2] === 'text' || args[2] === 'keyevent' || args[2] === 'tap' || args[2] === 'swipe')
  ) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidClipboardMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (argsStartWith(args, ANDROID_CLIPBOARD_SET_TEXT_PREFIX)) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidDoctorProbeAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (args.length === 3 && argsStartWith(args, ['shell', 'echo', 'ok'])) {
    return { stdout: 'ok\n', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidScreenshotDemoAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (args[0] === 'shell' && ANDROID_SCREENSHOT_DEMO_SHELL_COMMANDS.has(args.slice(1).join(' '))) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidSettingsMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  return (
    androidAppearanceMutationAdbResult(args) ??
    androidLocationMutationAdbResult(args) ??
    androidFingerprintMutationAdbResult(args) ??
    androidPermissionMutationAdbResult(args) ??
    androidSettingsPutAdbResult(args)
  );
}

function androidAppearanceMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (
    args.length === 5 &&
    argsStartWith(args, ['shell', 'cmd', 'uimode', 'night']) &&
    (args[4] === 'yes' || args[4] === 'no')
  ) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidLocationMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (args.length === 5 && argsStartWith(args, ['emu', 'geo', 'fix'])) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidFingerprintMutationAdbResult(
  args: readonly string[],
): AndroidAdbResult | undefined {
  if (
    args.length === 5 &&
    argsStartWith(args, ['shell', 'cmd', 'fingerprint']) &&
    (args[3] === 'touch' || args[3] === 'finger')
  ) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidPermissionMutationAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  // #1796: permission mutations name the acting user explicitly, because `pm` defaults
  // grant/revoke to user 0 rather than the foreground user. The scripted provider answers the
  // resolution and accepts the `--user <id>` form the production path now sends.
  if (args.length === 3 && argsStartWith(args, ['shell', 'am', 'get-current-user'])) {
    return { stdout: '0\n', stderr: '', exitCode: 0 };
  }
  const scoped = args[3] === '--user';
  const verb = args[2];
  if (
    argsStartWith(args, ['shell', 'pm']) &&
    (verb === 'grant' || verb === 'revoke') &&
    args.length === (scoped ? 7 : 5)
  ) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

/** The scripted display rotates the moment `user_rotation` lands, the way the settle expects. */
function androidDisplayRotationAdbResult(
  key: string,
  state: AndroidProviderShellState | undefined,
): AndroidAdbResult | undefined {
  if (key !== 'shell dumpsys display') return undefined;
  return {
    stdout: `    mCurrentOrientation=${state?.userRotation ?? '0'}\n    mActiveRenderFrameRate=60.000004\n`,
    stderr: '',
    exitCode: 0,
  };
}

function androidSettingsPutAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (
    args.length === 6 &&
    argsStartWith(args, ['shell', 'settings', 'put']) &&
    (args[3] === 'global' || args[3] === 'secure' || args[3] === 'system')
  ) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

const ANDROID_SCREENSHOT_DEMO_SHELL_COMMANDS = new Set([
  'settings put global sysui_demo_allowed 1',
  'am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0941',
  'am broadcast -a com.android.systemui.demo -e command notifications -e visible false',
  'am broadcast -a com.android.systemui.demo -e command exit',
]);

function foregroundAndroidComponent(state: AndroidProviderAppState, component: string): void {
  const packageName = component.split('/')[0];
  if (!packageName) return;
  state.runningPackages.add(packageName);
  state.foreground = component;
}

function androidPidofResult(
  state: AndroidProviderAppState,
  packageName: string,
): AndroidAdbResult | undefined {
  return state.runningPackages.has(packageName)
    ? { stdout: '4242\n', stderr: '', exitCode: 0 }
    : { stdout: '', stderr: '', exitCode: 1 };
}

function androidForegroundWindowDump(foreground: string | null): string {
  return foreground ? `mCurrentFocus=Window{42 u0 ${foreground}}\n` : 'mCurrentFocus=null\n';
}

function androidMetricsAdbResult(key: string): AndroidAdbResult | undefined {
  if (key === 'shell dumpsys cpuinfo') {
    return {
      stdout: [
        'Load: 1.0 / 0.5 / 0.25',
        '7.5% 1234/com.example.demo: 5.0% user + 2.5% kernel',
        '1.5% 2345/com.example.demo:sync: 1.0% user + 0.5% kernel',
        '0.3% 999/system_server: 0.2% user + 0.1% kernel',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    };
  }
  if (key.endsWith(' reset') && key.startsWith('shell dumpsys gfxinfo ')) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  if (key === 'shell dumpsys meminfo com.example.demo') {
    return {
      stdout: [
        '** MEMINFO in pid 18227 [com.example.demo] **',
        '                   Pss  Private  Private  Swapped     Heap     Heap     Heap',
        '                 Total    Dirty    Clean    Dirty     Size    Alloc     Free',
        '                ------   ------   ------   ------   ------   ------   ------',
        '          TOTAL   216524   208232     4384        0    82916    68345    14570',
        'App Summary',
        '  TOTAL PSS:   216,524            TOTAL RSS:   340,112       TOTAL SWAP PSS:        0',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    };
  }
  if (key === 'shell dumpsys gfxinfo com.example.demo framestats') {
    return {
      stdout: [
        'Uptime: 10000',
        'Stats since: 5000000000',
        'Total frames rendered: 4',
        'Janky frames: 1 (25.00%)',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    };
  }
  return undefined;
}

function androidPackageAdbResult(
  key: string,
  args: string[],
  dumpsysWindow?: () => string,
): AndroidAdbResult | undefined {
  return (
    androidSnapshotHelperProbeAdbResult(key) ??
    androidPackageDumpsysAdbResult(args) ??
    androidLaunchablePackagesAdbResult(args) ??
    androidInstalledPackagesAdbResult(key) ??
    androidProcessesAdbResult(key) ??
    androidForegroundReadAdbResult(key, dumpsysWindow)
  );
}

/** Each scripted app runs in a process named after its package, as Android does by default. */
function androidProcessesAdbResult(key: string): AndroidAdbResult | undefined {
  if (key !== 'shell dumpsys activity processes') return undefined;
  const packages = ['com.android.settings', 'com.android.systemui', 'com.example.demo'];
  return {
    stdout: packages
      .flatMap((packageName, index) => [
        `  *APP* UID 1014${index} ProcessRecord{9b0c5a${index} 456${index}:${packageName}/u0a14${index}}`,
        `    packageList={${packageName}}`,
      ])
      .join('\n'),
    stderr: '',
    exitCode: 0,
  };
}

/**
 * Named permission targets intersect the package's declared permissions (like `all` does),
 * so even a single-id grant reads `dumpsys package` first. The scripted dump declares
 * CAMERA, which is the only permission this harness grants.
 */
function androidPackageDumpsysAdbResult(args: string[]): AndroidAdbResult | undefined {
  if (args[0] !== 'shell' || args[1] !== 'dumpsys' || args[2] !== 'package' || !args[3]) {
    return undefined;
  }
  return {
    stdout: [
      'Packages:',
      `  Package [${args[3]}] (abc):`,
      '    requested permissions:',
      '      android.permission.CAMERA',
      '    User 0: ceDataInode=0 installed=true',
      '      runtime permissions:',
      '        android.permission.CAMERA: granted=false',
      'Queries:',
    ].join('\n'),
    stderr: '',
    exitCode: 0,
  };
}

function androidSnapshotHelperProbeAdbResult(key: string): AndroidAdbResult | undefined {
  if (key === 'shell dumpsys package com.callstack.agentdevice.snapshothelper') {
    return { stdout: '', stderr: '', exitCode: 1 };
  }
  return undefined;
}

function androidLaunchablePackagesAdbResult(args: readonly string[]): AndroidAdbResult | undefined {
  if (
    args.slice(0, 7).join(' ') ===
    'shell cmd package query-activities --brief -a android.intent.action.MAIN'
  ) {
    // Neither app declares an INFO activity.
    const stdout = args.includes('android.intent.category.INFO')
      ? 'No activities found\n'
      : '2 activities found:\ncom.android.settings/.Settings\ncom.example.demo/.MainActivity\n';
    return { stdout, stderr: '', exitCode: 0 };
  }
  return undefined;
}

function androidInstalledPackagesAdbResult(key: string): AndroidAdbResult | undefined {
  if (
    key === 'shell pm list packages -3' ||
    key === 'shell pm list packages' ||
    key === 'shell pm list packages --user 0'
  ) {
    return {
      stdout: 'package:com.example.demo\npackage:com.example.serviceonly\n',
      stderr: '',
      exitCode: 0,
    };
  }
  return undefined;
}

function androidForegroundReadAdbResult(
  key: string,
  dumpsysWindow?: () => string,
): AndroidAdbResult | undefined {
  if (
    key === 'shell dumpsys window windows' ||
    key === 'shell dumpsys window displays' ||
    key === 'shell dumpsys activity activities'
  ) {
    const focus =
      dumpsysWindow?.() ?? 'mCurrentFocus=Window{42 u0 com.android.settings/.Settings}\n';
    const display = '  Display: mDisplayId=0\n    init=1080x1920 420dpi cur=1080x1920\n';
    return {
      stdout: key === 'shell dumpsys window displays' ? `${display}${focus}` : focus,
      stderr: '',
      exitCode: 0,
    };
  }
  return undefined;
}

function androidCaptureAdbResult(
  key: string,
  searchText: string,
  snapshotXml?: () => string,
): AndroidAdbResult | undefined {
  if (key.includes('com.callstack.agentdevice.multitouchhelper/.MultiTouchInstrumentation')) {
    return {
      stdout: androidMultiTouchHelperOutput(),
      stderr: '',
      exitCode: 0,
    };
  }
  if (key.startsWith('shell am instrument ')) {
    return {
      stdout: androidSnapshotHelperOutput(snapshotXml?.() ?? androidSettingsXml(searchText)),
      stderr: '',
      exitCode: 0,
    };
  }
  if (key === 'exec-out screencap -p') {
    return { stdout: '', stderr: '', exitCode: 0, stdoutBuffer: validPng() };
  }
  return undefined;
}

export { androidSnapshotHelperOutput };

function androidMultiTouchHelperOutput(): string {
  return [
    'INSTRUMENTATION_RESULT: agentDeviceProtocol=android-multitouch-helper-v1',
    'INSTRUMENTATION_RESULT: helperApiVersion=1',
    'INSTRUMENTATION_RESULT: kind=swipe',
    'INSTRUMENTATION_RESULT: ok=true',
    'INSTRUMENTATION_RESULT: injectedEvents=2',
    'INSTRUMENTATION_RESULT: elapsedMs=100',
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
}

export function androidSettingsXml(
  searchText: string,
  options: { duplicateAppsRow?: boolean } = {},
): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<hierarchy rotation="0">',
    '  <node index="0" text="" resource-id="com.android.settings:id/main_content_scrollable_container" class="android.widget.ScrollView" package="com.android.settings" content-desc="" bounds="[0,0][390,600]" clickable="false" enabled="true">',
    '    <node index="0" text="Apps" resource-id="android:id/title" class="android.widget.TextView" package="com.android.settings" content-desc="" bounds="[24,124][152,178]" clickable="true" enabled="true" focusable="true" focused="false" />',
    `    <node index="1" text="${escapeXml(searchText)}" resource-id="com.android.settings:id/search" class="android.widget.EditText" package="com.android.settings" content-desc="Search" bounds="[16,24][374,80]" clickable="true" enabled="true" focusable="true" focused="true" password="false" />`,
    ...(options.duplicateAppsRow
      ? [
          '    <node index="2" text="Apps" resource-id="android:id/title" class="android.widget.TextView" package="com.android.settings" content-desc="Search result Apps" bounds="[24,190][220,244]" clickable="true" enabled="true" focusable="true" focused="false" />',
        ]
      : []),
    '  </node>',
    '</hierarchy>',
  ].join('\n');
}

function installFakeHostAdbGuard(): { argsLogPath: string; restore: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-device-provider-scenario-adb-'));
  const adbPath = path.join(tmpDir, 'adb');
  const argsLogPath = path.join(tmpDir, 'adb-args.log');
  fs.writeFileSync(
    adbPath,
    [
      '#!/bin/sh',
      String.raw`printf "%s\n" "$*" >> "$AGENT_DEVICE_TEST_ADB_ARGS_FILE"`,
      String.raw`printf "host adb must not be used in Provider scenario tests\n" >&2`,
      'exit 99',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.chmodSync(adbPath, 0o755);

  const previousPath = process.env.PATH;
  const previousArgsFile = process.env.AGENT_DEVICE_TEST_ADB_ARGS_FILE;
  const previousAuthHook = process.env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  process.env.PATH = `${tmpDir}${path.delimiter}${previousPath ?? ''}`;
  process.env.AGENT_DEVICE_TEST_ADB_ARGS_FILE = argsLogPath;
  delete process.env.AGENT_DEVICE_HTTP_AUTH_HOOK;

  return {
    argsLogPath,
    restore: () => {
      process.env.PATH = previousPath;
      restoreEnv('AGENT_DEVICE_TEST_ADB_ARGS_FILE', previousArgsFile);
      restoreEnv('AGENT_DEVICE_HTTP_AUTH_HOOK', previousAuthHook);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function readHostAdbCalls(argsLogPath: string): string[] {
  if (!fs.existsSync(argsLogPath)) return [];
  return fs
    .readFileSync(argsLogPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function makeScriptedLogcatProcess(executable: string, args: readonly string[]): AndroidAdbProcess {
  const background = runCmdBackground(executable, [...args], {
    allowFailure: true,
    captureOutput: false,
  });
  void background.wait.catch(() => undefined);
  return background.child;
}

function makeMockAdbProcess(args: readonly string[]): EventEmitter & AndroidAdbProcess {
  const child = new EventEmitter() as EventEmitter & AndroidAdbProcess;
  child.stdin = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    if (child.killed) return false;
    child.killed = true;
    child.stdout?.push(null);
    child.stderr?.push(null);
    queueMicrotask(() => child.emit('close', 0, null));
    return true;
  };
  queueMicrotask(() => {
    child.stdout?.push(`I/AgentDevice(4242): ${args.join(' ')}\n`);
    child.stdout?.push(null);
    child.stderr?.push(null);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });
  return child;
}

function createScriptedLogcatExecutable(tempRoot: string): string {
  const executable = path.join(tempRoot, 'provider-logcat');
  const networkEntry = JSON.stringify({
    method: 'POST',
    url: 'https://api.example.com/v1/login',
    status: 401,
    headers: { 'x-id': 'abc' },
    requestBody: { email: 'test@example.com' },
    responseBody: { error: 'bad_credentials' },
  });
  fs.writeFileSync(
    executable,
    [
      '#!/bin/sh',
      String.raw`printf "I/AgentDevice(4242): provider logcat\n"`,
      `printf '%s\\n' '04-01 10:00:15.000 D/Network(4242): ${networkEntry}'`,
      'trap \'test -n "$child" && kill "$child" 2>/dev/null; exit 0\' INT TERM',
      'while :; do sleep 10 & child=$!; wait "$child"; done',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.chmodSync(executable, 0o755);
  return executable;
}

export async function waitForFileContent(filePath: string, expected: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').includes(expected)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${expected} in ${filePath}`);
}
