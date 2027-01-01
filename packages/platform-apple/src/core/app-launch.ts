import path from 'node:path';
import { domainToASCII } from 'node:url';
import { isIosFamily, isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { isCommandTimeoutError, execFailureDetails } from '@agent-device/host-kit/command';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { ensureHostDirectory, writeHostTextFile } from '@agent-device/host-kit/host-file';
import { Deadline, retryWithPolicy } from '@agent-device/host-kit/retry';

import {
  LAUNCH_CONSOLE_DIRECT_APP_ONLY_MESSAGE,
  LAUNCH_CONSOLE_IOS_SIMULATOR_ONLY_MESSAGE,
} from '@agent-device/contracts/observability';

import {
  isDeepLinkTarget,
  isWebUrl,
  resolveIosDeviceDeepLinkBundleId,
} from '@agent-device/contracts/command';
import {
  IOS_APP_LAUNCH_TIMEOUT_MS,
  IOS_SIMULATOR_OPENURL_TIMEOUT_MS,
  IOS_SIMULATOR_TERMINATE_TIMEOUT_MS,
} from './config.ts';
import { resolveIosPhysicalDeviceControl } from './physical-device-control.ts';
import { runAppleRunnerCommand } from './runner-client.ts';
import type { AppleRunnerCommandOptions } from '@agent-device/apple-runner';
import {
  isSimulatorLaunchFBSError,
  probeSimulatorLaunchContext,
  classifyLaunchFailure,
  launchFailureHint,
} from './launch-diagnostics.ts';
import type { ApplicationLaunchReport } from '@agent-device/contracts/interactor-types';
import { ensureBootedSimulator, readSimulatorBootState } from './simulator.ts';
import { runXcrun, type ScopedSimctlCommand } from './tool-provider.ts';
import type { EnvMap } from '@agent-device/kernel/source-value';
import { macOsDesktop } from './macos-desktop.ts';
import { resolveIosApp } from './app-resolution.ts';
import { buildSimctlArgsForDevice, isSimctlStateOff } from './simctl.ts';

const IOS_SIMULATOR_CONSOLE_CAPTURE_MS = 25_000;
// `simctl openurl` keeps only this many bytes of a URL and still exits 0.
const IOS_SIMULATOR_OPENURL_MAX_BYTES = 2_047;
const IOS_SIMULATOR_LAUNCH_ARGS_WITH_URL_MESSAGE =
  '--launch-args is not supported with iOS simulator URL opens (simctl openurl ignores launch args). Launch the app first with --launch-args, then issue the URL open in a separate call.';

export const APP_LAUNCH_REASONS = {
  // CoreSimulator did not answer `simctl openurl` in time, so the URL open failed.
  simulatorOpenUrlTimeout: { reason: 'ios-simulator-openurl-timeout' },
  // `simctl openurl` would silently truncate the URL, so it is refused before the call.
  simulatorUrlTooLong: { reason: 'ios-simulator-url-too-long' },
  // The bundle hosts an iOS system surface, which `open` refuses to launch as an app.
  systemSurfaceHostNotOpenable: { reason: 'system-surface-host-not-openable' },
} as const satisfies ReasonTable<'open'>;

/**
 * A killed child answers nothing, so the bound cannot report whether the hand-off landed; the hint is
 * the operator's only notice that a retry can duplicate the deep link.
 */
export const IOS_SIMULATOR_OPENURL_TIMEOUT_HINT =
  'The Simulator may still have received the URL; CoreSimulator is slow to answer. Retry the open, or read any "Open in" prompt with alert get and answer it with alert accept --label "<open button>" or alert dismiss --label "<cancel button>".';

type SimulatorLaunchOptions = {
  voice?: boolean;
  launchConsole?: string;
  launchArgs?: string[];
  terminateRunningApp?: boolean;
};

// fallow-ignore-next-line complexity
export async function openIosApp(
  device: DeviceInfo,
  app: string,
  options?: SimulatorLaunchOptions & {
    appBundleId?: string;
    url?: string;
    runnerOptions?: AppleRunnerCommandOptions;
  },
): Promise<ApplicationLaunchReport | void> {
  const launchConsole = options?.launchConsole?.trim();
  const launchArgs = options?.launchArgs;
  if (launchConsole && (!isIosFamily(device) || device.kind !== 'simulator')) {
    throw new AppError('UNSUPPORTED_OPERATION', LAUNCH_CONSOLE_IOS_SIMULATOR_ONLY_MESSAGE);
  }
  if (isMacOs(device)) {
    if (launchArgs && launchArgs.length > 0) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        '--launch-args is not supported on macOS; launch arguments are currently iOS-only.',
      );
    }
    await macOsDesktop().openApp(device, app, options);
    return;
  }
  const explicitUrl = options?.url?.trim();
  if (explicitUrl) {
    if (launchConsole) {
      throw new AppError('INVALID_ARGS', LAUNCH_CONSOLE_DIRECT_APP_ONLY_MESSAGE);
    }
    if (!isDeepLinkTarget(explicitUrl)) {
      throw new AppError('INVALID_ARGS', 'open <app> <url> requires a valid URL target');
    }
    if (device.kind === 'simulator') {
      const sentUrl = toSimulatorUrl(explicitUrl);
      const shouldLaunchAppBeforeUrl = Boolean(launchArgs) || isWebUrl(explicitUrl);
      if (options?.terminateRunningApp || shouldLaunchAppBeforeUrl) {
        const bundleId = options?.appBundleId ?? (await resolveIosApp(device, app));
        if (shouldLaunchAppBeforeUrl) {
          await launchIosSimulatorApp(device, bundleId, {
            ...(launchArgs ? { launchArgs } : {}),
            ...(options?.terminateRunningApp ? { terminateRunningApp: true } : {}),
          });
        } else {
          await assertNotSystemSurfaceHost(bundleId);
          await ensureBootedSimulator(device);
          await terminateIosSimulatorApp(device, bundleId);
        }
      }
      // An app launched first has already marked the keyboard intros for this open.
      await openIosSimulatorUrl(device, sentUrl, undefined, options?.runnerOptions, {
        keyboardPrepared: shouldLaunchAppBeforeUrl,
      });
      return;
    }
    const appBundleId = options?.appBundleId ?? (await resolveIosApp(device, app));
    const bundleId = resolveIosDeviceDeepLinkBundleId(appBundleId, explicitUrl);
    if (!bundleId) {
      throw new AppError(
        'INVALID_ARGS',
        'Deep link open on iOS devices requires an active app bundle ID. Open the app first, then open the URL.',
      );
    }
    await launchIosDeviceProcess(device, bundleId, {
      payloadUrl: explicitUrl,
      launchArgs,
      runnerOptions: options?.runnerOptions,
    });
    return;
  }

  const deepLinkTarget = app.trim();
  if (isDeepLinkTarget(deepLinkTarget)) {
    if (launchConsole) {
      throw new AppError('INVALID_ARGS', LAUNCH_CONSOLE_DIRECT_APP_ONLY_MESSAGE);
    }
    if (device.kind === 'simulator') {
      await openIosSimulatorUrl(
        device,
        toSimulatorUrl(deepLinkTarget),
        launchArgs,
        options?.runnerOptions,
      );
      return;
    }
    const bundleId = resolveIosDeviceDeepLinkBundleId(options?.appBundleId, deepLinkTarget);
    if (!bundleId) {
      throw new AppError(
        'INVALID_ARGS',
        'Deep link open on iOS devices requires an active app bundle ID. Open the app first, then open the URL.',
      );
    }
    await launchIosDeviceProcess(device, bundleId, {
      payloadUrl: deepLinkTarget,
      launchArgs,
      runnerOptions: options?.runnerOptions,
    });
    return;
  }

  const bundleId = options?.appBundleId ?? (await resolveIosApp(device, app));
  if (device.kind === 'simulator') {
    return await launchIosSimulatorApp(device, bundleId, {
      ...(options?.voice ? { voice: true, signal: options.runnerOptions?.signal } : {}),
      ...(launchConsole ? { launchConsole } : {}),
      ...(launchArgs ? { launchArgs } : {}),
      ...(options?.terminateRunningApp ? { terminateRunningApp: true } : {}),
    });
  }

  await launchIosDeviceProcess(device, bundleId, {
    launchArgs,
    runnerOptions: options?.runnerOptions,
  });
}

// `simctl` sends Foundation's percent-encoded form, so encode here and measure what is sent. Runs
// before any terminate or launch, so a refused URL leaves the app as it was.
function toSimulatorUrl(url: string): string {
  const sent = percentEncodeUrl(url);
  const length = Buffer.byteLength(sent);
  if (length <= IOS_SIMULATOR_OPENURL_MAX_BYTES) return sent;
  throw new AppError(
    'INVALID_ARGS',
    `The encoded URL is ${length} bytes; iOS simulator URL opens are limited to ${IOS_SIMULATOR_OPENURL_MAX_BYTES} bytes.`,
    {
      reason: APP_LAUNCH_REASONS.simulatorUrlTooLong.reason,
      length,
      maxLength: IOS_SIMULATOR_OPENURL_MAX_BYTES,
    },
  );
}

// Keeps existing `%XX` sequences. Foundation also sends `scheme:/path` as `scheme:///path`.
function percentEncodeUrl(url: string): string {
  const [prefix = '', scheme = '', authority] =
    /^([a-z][a-z0-9+.-]*):(?:\/\/([^/?#]*)|(?=\/))?/i.exec(url) ?? [];
  const rest = url.slice(prefix.length);
  const head =
    authority !== undefined
      ? `${scheme}://${encodeAuthority(scheme, authority)}`
      : prefix && rest.startsWith('/')
        ? `${scheme}://`
        : prefix;
  let inFragment = false;
  return (
    head +
    rest.replaceAll(/%(?![0-9a-f]{2})|#|[^a-z0-9\-._~:/?@!$&'()*+,;=%#]+/gi, (match) => {
      if (match === '#' && !inFragment) {
        inFragment = true;
        return match;
      }
      return percentEncode(match);
    })
  );
}

// An `http(s)` host is sent as punycode; brackets stay for IPv6 addresses.
function encodeAuthority(scheme: string, authority: string): string {
  const [, userInfo = '', host = '', port = ''] = /^(.*@)?(.*?)(:\d*)?$/s.exec(authority) ?? [];
  const punycode =
    /^https?$/i.test(scheme) && /[^\u0020-\u007e]/.test(host) ? domainToASCII(host) : '';
  const encode = (part: string) =>
    part.replaceAll(/%(?![0-9a-f]{2})|[^a-z0-9\-._~:@[\]!$&'()*+,;=%]+/gi, percentEncode);
  return `${encode(userInfo)}${punycode || encode(host)}${port}`;
}

// The Buffer round trip replaces lone surrogates, which `encodeURIComponent` rejects.
function percentEncode(text: string): string {
  return encodeURIComponent(Buffer.from(text).toString());
}

async function openIosSimulatorUrl(
  device: DeviceInfo,
  url: string,
  launchArgs: string[] | undefined,
  runnerOptions?: AppleRunnerCommandOptions,
  { keyboardPrepared = false } = {},
): Promise<void> {
  if (launchArgs && launchArgs.length > 0) {
    throw new AppError('INVALID_ARGS', IOS_SIMULATOR_LAUNCH_ARGS_WITH_URL_MESSAGE);
  }
  await ensureBootedSimulator(device);
  await prepareIosSimulatorForLaunch(device, { keyboard: !keyboardPrepared });
  const args = buildSimctlArgsForDevice(device, ['openurl', device.id, url]);
  try {
    await runXcrun(args, {
      timeoutMs: IOS_SIMULATOR_OPENURL_TIMEOUT_MS,
      ...(runnerOptions?.signal ? { signal: runnerOptions.signal } : {}),
    });
  } catch (error) {
    // Only a bound this call armed is relabelled; a cancelled request stays a cancelled request.
    if (!isCommandTimeoutError(error)) throw error;
    throw new AppError(
      'COMMAND_FAILED',
      `xcrun simctl openurl did not answer within ${IOS_SIMULATOR_OPENURL_TIMEOUT_MS}ms.`,
      {
        ...error.details,
        reason: APP_LAUNCH_REASONS.simulatorOpenUrlTimeout.reason,
        timeoutMs: IOS_SIMULATOR_OPENURL_TIMEOUT_MS,
        deviceId: device.id,
        hint: IOS_SIMULATOR_OPENURL_TIMEOUT_HINT,
      },
    );
  }
}

async function prepareIosSimulatorForLaunch(
  device: DeviceInfo,
  options: { keyboard: boolean },
): Promise<void> {
  const keyboard = options.keyboard
    ? import('./ios-simulator-keyboard.ts').then((module) =>
        module.prepareIosSimulatorKeyboardIntros(device),
      )
    : undefined;
  const { prepareIosSimulatorAccessibility } = await import('./ios-simulator-accessibility.ts');
  await Promise.all([keyboard, prepareIosSimulatorAccessibility(device)]);
}

export async function openIosDevice(device: DeviceInfo): Promise<void> {
  if (isMacOs(device)) {
    return;
  }
  if (device.kind !== 'simulator') return;
  await ensureBootedSimulator(device);
}

export async function closeIosApp(
  device: DeviceInfo,
  app: string,
  runnerOptions: AppleRunnerCommandOptions | undefined,
  env: Readonly<EnvMap>,
): Promise<void> {
  if (isMacOs(device)) {
    await macOsDesktop().closeApp(device, app, env);
    return;
  }
  const bundleId = await resolveIosApp(device, app);
  await assertNotSystemSurfaceHost(bundleId);
  if (device.kind === 'simulator') {
    try {
      await terminateIosSimulatorApp(device, bundleId);
    } catch (error) {
      // A simulator that is off runs no app, so there is nothing left to close. Close never boots it.
      const state = await readSimulatorBootState(device, {
        timeoutMs: IOS_SIMULATOR_TERMINATE_TIMEOUT_MS,
      }).catch(() => null);
      if (!isSimctlStateOff(state)) throw error;
    }
    return;
  }

  await resolveIosPhysicalDeviceControl(device).terminateApp(device, bundleId, {
    runnerOptions,
    runRunnerCommand: runAppleRunnerCommand,
  });
}

/**
 * A system-hosted surface (e.g. the web sign-in sheet in `com.apple.SafariViewService`) must never
 * be launched, activated, or terminated: doing so cancels what it presents (issue #2438). While it
 * is on screen it appears in the session app's snapshots on its own and is driven in place.
 *
 * Every resolved-bundle launch and terminate calls this, so the URL and deep-link branches are
 * covered too, not just a plain `open <bundle>`. The registry import is deferred to keep the
 * app-lifecycle facade's eager closure flat.
 */
async function assertNotSystemSurfaceHost(bundleId: string): Promise<void> {
  const { iosSystemSurfaceHost, iosSystemSurfaceOpenRefusal } =
    await import('@agent-device/contracts/ios-system-surface');
  if (!iosSystemSurfaceHost(bundleId)) return;
  throw new AppError('UNSUPPORTED_OPERATION', iosSystemSurfaceOpenRefusal(bundleId), {
    reason: APP_LAUNCH_REASONS.systemSurfaceHostNotOpenable.reason,
    appBundleId: bundleId,
  });
}

async function terminateIosSimulatorApp(device: DeviceInfo, bundleId: string): Promise<void> {
  const terminateArgs = buildSimctlArgsForDevice(device, ['terminate', device.id, bundleId]);
  const result = await runXcrun(terminateArgs, {
    allowFailure: true,
    timeoutMs: IOS_SIMULATOR_TERMINATE_TIMEOUT_MS,
  });
  if (result.exitCode === 0 || result.stderr.toLowerCase().includes('found nothing to terminate')) {
    const { forgetVoiceApp } = await import('../audio/voice-launch.ts');
    await forgetVoiceApp(device, bundleId);
    return;
  }
  throw new AppError(
    'COMMAND_FAILED',
    `xcrun exited with code ${result.exitCode}`,
    execFailureDetails(result, { cmd: 'xcrun', args: terminateArgs }),
  );
}

async function launchIosSimulatorApp(
  device: DeviceInfo,
  bundleId: string,
  options?: SimulatorLaunchOptions & { signal?: AbortSignal },
): Promise<ApplicationLaunchReport> {
  await assertNotSystemSurfaceHost(bundleId);
  await ensureBootedSimulator(device);
  await prepareIosSimulatorForLaunch(device, { keyboard: true });

  if (options?.voice) {
    const { launchVoiceApp } = await import('../audio/voice-launch.ts');
    await launchVoiceApp(device, bundleId, options.launchArgs ?? [], options.signal);
    return {};
  }
  if (restartsSimulatorApp(options)) {
    const { forgetVoiceApp } = await import('../audio/voice-launch.ts');
    await forgetVoiceApp(device, bundleId);
  }

  let consecutiveFBSFailures = 0;
  const MAX_CONSECUTIVE_FBS_FAILURES = 3;

  const launchDeadline = Deadline.fromTimeoutMs(IOS_APP_LAUNCH_TIMEOUT_MS);
  try {
    return await retryWithPolicy(
      async ({ deadline: attemptDeadline }) => {
        if (attemptDeadline?.isExpired()) {
          throw new AppError('COMMAND_FAILED', 'App launch deadline exceeded', {
            timeoutMs: IOS_APP_LAUNCH_TIMEOUT_MS,
          });
        }

        const launchArgs = buildSimctlArgsForDevice(
          device,
          buildIosSimulatorLaunchArgs(device.id, bundleId, options),
        );
        const result = options?.launchConsole
          ? await runIosSimulatorConsoleLaunch(launchArgs, options.launchConsole)
          : await runXcrun(launchArgs, {
              allowFailure: true,
            });
        if (result.exitCode === 0) {
          // simctl prints `<bundle id>: <pid>`.
          const pid = /^\S+: (\d+)\b/.exec(result.stdout)?.[1];
          return pid ? { launchedPid: Number(pid) } : {};
        }

        throw new AppError(
          'COMMAND_FAILED',
          `xcrun exited with code ${result.exitCode}`,
          execFailureDetails(result, { cmd: 'xcrun', args: launchArgs }),
        );
      },
      {
        maxAttempts: 10,
        baseDelayMs: 1_000,
        maxDelayMs: 5_000,
        jitter: 0.2,
        shouldRetry(error: unknown) {
          if (!isSimulatorLaunchFBSError(error)) return false;
          consecutiveFBSFailures += 1;
          return consecutiveFBSFailures < MAX_CONSECUTIVE_FBS_FAILURES;
        },
      },
      { deadline: launchDeadline },
    );
  } catch (error) {
    if (isSimulatorLaunchFBSError(error)) {
      const probe = await probeSimulatorLaunchContext(device, bundleId);
      const reason = classifyLaunchFailure(probe);
      const hint = `${launchFailureHint(reason)} Device: ${device.name}.`;
      error.details = { ...error.details, hint };
    }
    throw error;
  }
}

function restartsSimulatorApp(options?: SimulatorLaunchOptions) {
  return options?.terminateRunningApp || Boolean(options?.launchArgs?.length);
}

function buildIosSimulatorLaunchArgs(
  deviceId: string,
  bundleId: string,
  options?: SimulatorLaunchOptions,
): string[] {
  const args = ['launch'];
  const launchArgs = options?.launchArgs;
  // `--console-pty` is the console mode this path needs: simctl writes the app's bytes to its own
  // stdout through a PTY, which is what the caller redirects. `--stdout=<path>`/`--stderr=<path>`
  // cannot substitute, because they resolve the given path inside the device's data container
  // rather than on the host. Verified on Xcode 27.1.
  if (options?.launchConsole) args.push('--console-pty');
  // `simctl launch` on an already-running app brings the existing process forward and ignores
  // launch arguments unless `--terminate-running-process` restarts it with the new argv.
  if (restartsSimulatorApp(options)) args.push('--terminate-running-process');
  args.push(deviceId, bundleId);
  if (launchArgs && launchArgs.length > 0) {
    args.push(...launchArgs);
  }
  return args;
}

async function runIosSimulatorConsoleLaunch(
  launchArgs: ScopedSimctlCommand,
  logPath: string,
): Promise<Awaited<ReturnType<typeof runXcrun>>> {
  await ensureHostDirectory(path.dirname(logPath));
  try {
    const result = await runXcrun(launchArgs, {
      allowFailure: true,
      timeoutMs: IOS_SIMULATOR_CONSOLE_CAPTURE_MS,
    });
    await writeIosSimulatorConsoleLog(logPath, result.stdout, result.stderr);
    return result;
  } catch (error) {
    const appError = error instanceof AppError ? error : undefined;
    const details = appError?.details;
    if (details?.timeoutMs === IOS_SIMULATOR_CONSOLE_CAPTURE_MS) {
      const stdout = typeof details.stdout === 'string' ? details.stdout : '';
      const stderr = typeof details.stderr === 'string' ? details.stderr : '';
      await writeIosSimulatorConsoleLog(logPath, stdout, stderr);
      emitDiagnostic({
        level: 'warn',
        phase: 'ios_simulator_launch_console_capture_timeout',
        data: {
          timeoutMs: IOS_SIMULATOR_CONSOLE_CAPTURE_MS,
          logPath,
          stdoutBytes: Buffer.byteLength(stdout),
          stderrBytes: Buffer.byteLength(stderr),
        },
      });
      return { stdout, stderr, exitCode: 0 };
    }
    throw error;
  }
}

async function writeIosSimulatorConsoleLog(
  logPath: string,
  stdout: string,
  stderr: string,
): Promise<void> {
  await writeHostTextFile(logPath, joinProcessOutput(stdout, stderr));
}

function joinProcessOutput(stdout: string, stderr: string): string {
  if (!stdout || !stderr || stdout.endsWith('\n') || stdout.endsWith('\r')) {
    return `${stdout}${stderr}`;
  }
  return `${stdout}\n${stderr}`;
}

async function launchIosDeviceProcess(
  device: DeviceInfo,
  bundleId: string,
  options?: {
    payloadUrl?: string;
    launchArgs?: string[];
    runnerOptions?: AppleRunnerCommandOptions;
  },
): Promise<void> {
  await assertNotSystemSurfaceHost(bundleId);
  await resolveIosPhysicalDeviceControl(device).launchApp(device, bundleId, {
    ...options,
    runRunnerCommand: runAppleRunnerCommand,
  });
}
