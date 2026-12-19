import type {
  AndroidEmulatorTerminateConfirmation,
  DeviceReadinessRuntimeHost,
} from '@agent-device/contracts/device-readiness-runtime';
import { readAndroidEmulatorLaunchStartTime } from '@agent-device/platform-android/device-boot';
import { listLocalDeviceInventory } from '@agent-device/device-selection/device-inventory-context';
import { runCmd, runCmdDetached, runCmdDetachedMonitored } from '@agent-device/host-kit/command';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { stopProcessAndConfirmExit } from '@agent-device/host-kit/process';

const LSAPPINFO_PID = /"pid"=(\d+)/;
const EMULATOR_STOP_BUDGET = { termTimeoutMs: 1_500, killTimeoutMs: 1_500 } as const;

// The macOS emulator has no flag to open its window without activating, so this JXA script waits
// for the emulator to become frontmost and reactivates the app that was frontmost before it.
// argv: emulator pid, frontmost pid before launch, watch budget in ms.
const RETURN_FOCUS_SCRIPT = `ObjC.import('AppKit');
function run(argv) {
  const emulatorPid = Number(argv[0]);
  let previousPid = Number(argv[1]);
  const deadline = Date.now() + Number(argv[2]);
  const workspace = $.NSWorkspace.sharedWorkspace;
  while (Date.now() < deadline) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
    const front = workspace.frontmostApplication;
    const frontPid = front.isNil() ? 0 : front.processIdentifier;
    if (frontPid !== emulatorPid) {
      if (frontPid !== 0) previousPid = frontPid;
      continue;
    }
    const previous = $.NSRunningApplication.runningApplicationWithProcessIdentifier(previousPid);
    if (!previous.isNil()) previous.activateWithOptions(0);
    return;
  }
}`;

export function createAndroidEmulatorHost(
  hostPlatform: NodeJS.Platform = process.platform,
  /** ADR 0029: the daemon policy's last line against a shutdown, whichever command asks. */
  assertShutdownAllowed: () => void = () => {},
): DeviceReadinessRuntimeHost['androidEmulator'] {
  // What each launch recorded about its emulator, so terminate signals only that process.
  const launched = new Map<number, { avdName: string; startTime: Promise<string | null> }>();
  const terminate = async (pid: number): Promise<AndroidEmulatorTerminateConfirmation> => {
    // Asked of a launched emulator, a teardown is a shutdown: the policy is consulted before the
    // process table is read, so a denied daemon leaves this launch running.
    assertShutdownAllowed();
    const record = launched.get(pid);
    if (!record) {
      // Nothing names this pid as an emulator this host started, so nothing is signaled.
      emitDiagnostic({
        level: 'warn',
        phase: 'android_emulator_terminate_unrecorded_pid',
        data: { pid },
      });
      return 'not_confirmed';
    }
    const startTime = await record.startTime;
    if (!startTime) {
      // A pid this host may have reused cannot be named against a lifetime that was never read,
      // so nothing is signaled. The start time was read once at launch, so no later terminate can
      // recover it; the record stays so this host keeps answering for the pid it launched.
      emitDiagnostic({
        level: 'warn',
        phase: 'android_emulator_terminate_unproven_identity',
        data: { pid },
      });
      return 'not_confirmed';
    }
    const stop = await stopProcessAndConfirmExit(
      {
        pid,
        identity: {
          startTime,
          matches: (command) => isEmulatorCommandFor(command, record.avdName),
        },
      },
      EMULATOR_STOP_BUDGET,
    );
    // A stop that could not prove the exit keeps the record, so a later terminate can retry.
    if (stop.status === 'stopped') launched.delete(pid);
    return stop.status === 'stopped' ? 'stopped' : 'not_confirmed';
  };
  return Object.freeze({
    discover: async (request, signal) => {
      signal.throwIfAborted();
      const devices = await listLocalDeviceInventory(request);
      signal.throwIfAborted();
      return devices;
    },
    launch: async (avdName, headless, bootBudgetMs) => {
      const args = ['-avd', avdName];
      if (headless) args.push('-no-window', '-no-audio');
      const frontmostPid =
        !headless && hostPlatform === 'darwin'
          ? await readFrontmostAppPid().catch(() => undefined)
          : undefined;
      const pid = runCmdDetached('emulator', args);
      launched.set(pid, {
        avdName,
        startTime: readAndroidEmulatorLaunchStartTime(pid),
      });
      if (frontmostPid !== undefined) returnFocusAfterLaunch(pid, frontmostPid, bootBudgetMs);
      return pid;
    },
    bindLaunchedEmulator: async (pid) => {
      // Binding is recording what this launch was: the pid this process spawned and when the host
      // says it started. Close proves the emulator answering the serial is still that process.
      const record = launched.get(pid);
      if (!record) return undefined;
      const startTime = await record.startTime;
      return startTime ? { pid, startTime } : undefined;
    },
    terminate,
  });
}

/**
 * Hands focus back to the app that was frontmost before a windowed launch. This is best effort: a
 * focus helper that fails to start never fails the launch or stops the booting emulator, and only
 * leaves a diagnostic.
 */
function returnFocusAfterLaunch(pid: number, frontmostPid: number, bootBudgetMs: number): void {
  const reportFailure = (error: string): void => {
    emitDiagnostic({
      level: 'warn',
      phase: 'android_emulator_focus_return_failed',
      data: { pid, error },
    });
  };
  try {
    const helper = runCmdDetachedMonitored('osascript', [
      '-l',
      'JavaScript',
      '-e',
      RETURN_FOCUS_SCRIPT,
      String(pid),
      String(frontmostPid),
      String(bootBudgetMs),
    ]);
    void helper.exited.then((exit) => {
      if (exit.error !== undefined) reportFailure(exit.error);
    });
  } catch (error) {
    reportFailure(error instanceof Error ? error.message : String(error));
  }
}

function isEmulatorCommandFor(command: string, avdName: string): boolean {
  const args = command.split(/\s+/);
  const avdFlag = args.indexOf('-avd');
  return avdFlag >= 0 && args[avdFlag + 1] === avdName;
}

async function readFrontmostAppPid(): Promise<number | undefined> {
  const front = await runCmd('/usr/bin/lsappinfo', ['front'], {
    allowFailure: true,
    timeoutMs: 1_000,
  });
  const asn = front.stdout.trim();
  if (!asn) return undefined;
  const info = await runCmd('/usr/bin/lsappinfo', ['info', '-only', 'pid', asn], {
    allowFailure: true,
    timeoutMs: 1_000,
  });
  const pid = LSAPPINFO_PID.exec(info.stdout)?.[1];
  return pid === undefined ? undefined : Number(pid);
}
