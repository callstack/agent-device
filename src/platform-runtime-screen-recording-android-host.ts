import path from 'node:path';
import { execFailureDetails } from '@agent-device/host-kit/command';
import {
  ANDROID_SCREEN_RECORDING_REASONS,
  type AndroidScreenRecordingProcessIdentity,
  type AndroidScreenRecordingProcessOwnership,
  type AndroidScreenRecordingTransport,
} from '@agent-device/contracts/screen-recording-runtime-host';
import { AppError } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { type ShellWord, shellFragment, shellQuote } from '@agent-device/kernel/device-shell';
import { isPlayableVideo } from '@agent-device/capture-kit/recording-video';
import { loadAndroidMechanics } from './platform-runtime-android-mechanics.ts';

const ANDROID_MANIFEST_NAME = 'agent-device-recording-active.json';
const ADB_TIMEOUT_MS = 5_000;
const BIT_RATE = { medium: 8_000_000, high: 20_000_000 } as const;

export async function createAndroidScreenRecordingTransport(
  device: DeviceInfo,
  host: HostEnvironment,
): Promise<AndroidScreenRecordingTransport> {
  const { resolveAndroidAdbExecutor, resolveScopedAndroidAdbBackgroundTransport, runAdbShell } =
    await loadAndroidMechanics();
  const adb = resolveAndroidAdbExecutor(device);
  const scoped = resolveScopedAndroidAdbBackgroundTransport(device);
  const shell = async (words: readonly ShellWord[], signal?: AbortSignal) =>
    await runAdbShell(adb, words, { allowFailure: true, timeoutMs: ADB_TIMEOUT_MS, signal });
  // `test -e` exits 0 on a path it saw and 1 on a path it did not, so only those two answers are
  // evidence. Any other exit — a killed probe, a device that went away mid-call, a shell that could
  // not run the test — says nothing about the path and must not read as an absence.
  const probeRemotePath = async (
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<'present' | 'absent' | 'uncertain'> => {
    const probed = await shell(['test', '-e', remotePath], signal);
    if (probed.exitCode === 0) return 'present';
    return probed.exitCode === 1 && probed.stderr.trim() === '' ? 'absent' : 'uncertain';
  };
  return Object.freeze({
    mode: scoped.mode,
    start: async ({ remotePath, quality = 'medium', size }, signal) => {
      const videoSize = size === 'reduced' ? await readReducedVideoSize(shell, signal) : undefined;
      const launch = await shell(
        [shellFragment(buildScreenrecordStartCommand(remotePath, BIT_RATE[quality], videoSize))],
        signal,
      );
      const remotePid = parseScreenrecordLaunchPid(launch.stdout);
      if (!remotePid) {
        // The launch answered no pid: the device shell itself failed, or a pty stream merged the
        // recorder's output past the marker. The capture still holds the recorder's verdict when the
        // recorder ran at all, so it answers here too.
        throw await screenrecordStartFailure(
          shell,
          remotePath,
          'Android screenrecord did not return a process id',
          signal,
        );
      }
      const inspected = await inspectAndroidScreenRecordingProcess(
        shell,
        { pid: remotePid, remotePath, startTime: '' },
        signal,
      );
      if (inspected.status !== 'owned-alive' || !inspected.process) {
        // A recorder the device refuses is gone within a few hundred milliseconds, so this probe is
        // already the common refusal path. The capture answers with the recorder's own verdict when
        // it holds one; when it holds nothing, the neutral error stands.
        throw await screenrecordStartFailure(
          shell,
          remotePath,
          'Android screenrecord did not expose a complete process identity',
          signal,
        );
      }
      // The capture stays: readiness in `startChunkAt` decides whether this recorder produced frames,
      // and a recorder that died between this probe and that answer is refused the same way.
      return Object.freeze({ process: inspected.process });
    },
    readStartupFailure: (remotePath, signal) =>
      readScreenrecordStartupFailure(shell, remotePath, signal),
    discardStartupCapture: (remotePath, signal) =>
      discardScreenrecordStartupCapture(shell, remotePath, signal),
    inspect: async (process, signal) =>
      (await inspectAndroidScreenRecordingProcess(shell, process, signal)).status,
    stop: async (process, options, signal) => {
      const inspected = await inspectAndroidScreenRecordingProcess(shell, process, signal);
      if (inspected.status === 'missing') return 'already-missing';
      if (inspected.status === 'foreign-writer') return 'ownership-lost';
      if (inspected.status !== 'owned-alive') return inspected.status;
      const stopped = await shell(['kill', options?.force ? '-9' : '-2', process.pid], signal);
      return stopped.exitCode === 0 ? 'stopped' : 'uncertain';
    },
    exists: async (remotePath, signal) => {
      const probe = await probeRemotePath(remotePath, signal);
      if (probe === 'present') return true;
      return probe === 'absent' ? false : 'uncertain';
    },
    size: async (remotePath, signal) => {
      const probe = await probeRemotePath(remotePath, signal);
      if (probe !== 'present') return probe === 'absent' ? undefined : 'uncertain';
      const result = await shell(['stat', '-c', '%s', remotePath], signal);
      if (result.exitCode !== 0 || !/^\d+$/.test(result.stdout.trim())) return 'uncertain';
      const size = Number(result.stdout.trim());
      return Number.isSafeInteger(size) && size >= 0 ? size : 'uncertain';
    },
    probeRunningWriters: async (remotePath, signal) => {
      // `NAME` is the basename of a process's argv[0], the same word the identity probe requires to
      // be `screenrecord`, so a row naming anything else cannot be a writer and is not read. A device
      // runs hundreds of processes, and reading each one's identity in parallel times adb out.
      const result = await shell(['ps', '-A', '-o', 'pid=,name='], signal);
      if (result.exitCode !== 0) return { writers: [], conclusive: false };
      const rows = result.stdout.split('\n').flatMap((line) => {
        const [pid, name] = line.trim().split(/\s+/, 2);
        return pid && /^\d+$/.test(pid) ? [{ pid, name }] : [];
      });
      // A device always runs processes, so a table with no row is a `ps` that ignored `-o`, such as
      // the toolbox one before API 26, not proof that nothing writes the path.
      if (rows.length === 0) return { writers: [], conclusive: false };
      const pids = rows
        .filter(({ name }) => name === undefined || name === 'screenrecord')
        .map(({ pid }) => pid);
      const inspected = await Promise.all(
        pids.map(
          async (pid) =>
            await inspectAndroidScreenRecordingProcess(
              shell,
              { pid, remotePath, startTime: '' },
              signal,
            ),
        ),
      );
      return {
        writers: inspected.flatMap((outcome) =>
          outcome.status === 'owned-alive' && outcome.process ? [outcome.process] : [],
        ),
        conclusive: !inspected.some((outcome) => outcome.status === 'uncertain'),
      };
    },
    pullPlayable: async ({ remotePath, outputPath }, signal) => {
      const result = await adb(['pull', remotePath, outputPath], {
        allowFailure: true,
        signal,
      });
      return {
        ...result,
        playable: result.exitCode === 0 && (await isPlayableVideo(outputPath, host)),
      };
    },
    remove: async (remotePath, signal) =>
      (await shell(['rm', '-f', remotePath], signal)).exitCode === 0,
    manifestPathFor: (remotePath) => `${path.posix.dirname(remotePath)}/${ANDROID_MANIFEST_NAME}`,
    readManifest: async (manifestPath, signal) => {
      const exists = await shell(['test', '-e', manifestPath], signal);
      if (exists.exitCode !== 0) {
        return exists.exitCode === 1 && exists.stderr.trim() === ''
          ? { status: 'missing' as const }
          : {
              status: 'unavailable' as const,
              message: exists.stderr.trim() || 'Android recording manifest probe failed',
            };
      }
      const result = await shell(['cat', manifestPath], signal);
      return result.exitCode === 0
        ? { status: 'read' as const, contents: result.stdout }
        : {
            status: 'unavailable' as const,
            message: result.stderr.trim() || 'Android recording manifest could not be read',
          };
    },
    writeManifest: async ({ manifestPath, contents }, signal) => {
      const temporary = `${manifestPath}.tmp`;
      const result = await shell(
        [
          shellFragment(
            `printf %s ${shellQuote(contents)} > ${shellQuote(temporary)} && mv -f ${shellQuote(temporary)} ${shellQuote(manifestPath)}`,
          ),
        ],
        signal,
      );
      if (result.exitCode !== 0) throw new Error('failed to write Android recording manifest');
    },
    removeManifest: async (manifestPath, signal) =>
      (await shell(['rm', '-f', manifestPath], signal)).exitCode === 0,
    observeBootTimeMs: async (signal) => {
      const { androidBootObservation } = await import('@agent-device/platform-android/device-boot');
      try {
        // Storage reads as absent until the boot completed, until a file-based-encryption device's
        // user unlocked credential storage, and until emulated storage is mounted. One shell runs on
        // one boot, so its readiness, boot id and uptime all describe the same boot.
        const probeStartedAtMs = Date.now();
        const read = await shell(
          [
            shellFragment(
              'getprop sys.boot_completed; getprop ro.crypto.type; getprop sys.user.0.ce_available; ' +
                'cat /proc/sys/kernel/random/boot_id; cat /proc/uptime; ' +
                "grep -c ' /storage/emulated ' /proc/mounts",
            ),
          ],
          signal,
        );
        const [completed, encryption, unlocked, bootId = '', uptime = '', mounts = ''] = read.stdout
          .split('\n')
          .map((line) => line.trim());
        if (
          read.exitCode !== 0 ||
          completed !== '1' ||
          (encryption === 'file' && unlocked !== 'true') ||
          !/^[\da-f-]{8,}$/i.test(bootId) ||
          !(Number(mounts) > 0)
        )
          return { observed: false, reason: 'unobserved' } as const;
        const boot = androidBootObservation(probeStartedAtMs, { exitCode: 0, stdout: uptime });
        return boot.observed
          ? { ...boot, bootId }
          : ({ observed: false, reason: 'unobserved' } as const);
      } catch {
        // A read that timed out or lost the device names no boot, which proves nothing.
        return { observed: false, reason: 'unobserved' } as const;
      }
    },
  });
}

type AndroidShell = (
  words: readonly ShellWord[],
  signal?: AbortSignal,
) => Promise<
  Readonly<{ stdout: string; stderr: string; exitCode: number | null; signal?: string }>
>;

/** What the bounded read-back of the capture file answers. */
type ScreenrecordStartupCapture = Readonly<{ stdout: string; stderr: string }>;

/**
 * The launch command's own answer line, prefix-tagged so nothing else on stdout can read as a pid.
 * A transport that runs the device shell on a pty merges the device's stderr into stdout, so the
 * recorder's refusal text, the device shell's own complaints, and the pid share one stream.
 */
const STARTUP_PID_MARKER = 'agent-device-screenrecord-pid';

/** The pid from the marker line, or nothing when the launch never answered with one. */
function parseScreenrecordLaunchPid(stdout: string): string | undefined {
  for (const line of stdout.split('\n')) {
    const pid = /^agent-device-screenrecord-pid:(\d+)$/.exec(line.trim())?.[1];
    if (pid) return pid;
  }
  return undefined;
}

/**
 * The most of the recorder's startup output a refusal reads back. A recorder the device keeps
 * restarting would otherwise write until the partition is full, and the report needs only the
 * recorder's first verdict.
 */
const STARTUP_OUTPUT_LIMIT_BYTES = 1_000;

/**
 * The capture file for one artifact: a sibling of it, so the redirect opens wherever the recording
 * itself is allowed. The launch writes the manifest into that directory before it dispatches this
 * command, so the capture directory is never a new place the start can fail.
 */
function screenrecordStartupLogPath(remotePath: string): string {
  return `${remotePath}.err`;
}

/**
 * The device-shell command that starts one recorder and reports its pid. It answers as fast as the
 * device shell forks the job: no liveness wait, because a recorder the device refuses is reported by
 * the identity probe's own presence check and by readiness. What the launch adds is the redirect —
 * a `screenrecord` that cannot open its artifact writes its reason to the capture file and exits, so
 * a dead recorder still has its explanation to carry.
 * The reported pid is the recorder's own, because a job of one simple command with redirections runs
 * without a subshell, so the probe keeps reading `screenrecord` in that pid's command line. The
 * capture outlives the launch: the chunk owner discards it once readiness proves frames, and reads
 * it back once when the recorder is gone.
 */
function buildScreenrecordStartCommand(
  remotePath: string,
  bitRate: number,
  videoSize?: string,
): string {
  const startupLog = shellQuote(screenrecordStartupLogPath(remotePath));
  const sizeFlag = videoSize ? ` --size ${videoSize}` : '';
  return `screenrecord --bit-rate ${bitRate}${sizeFlag} ${shellQuote(remotePath)} >/dev/null 2>${startupLog} & echo ${STARTUP_PID_MARKER}:$!`;
}

const REDUCED_LONG_SIDE = 1280;

/**
 * The size a recorder whose encoder refused the native resolution is retried at: the screen's
 * aspect ratio with the longer side at most 1280, both sides rounded down to even numbers.
 */
export function reducedVideoSize(width: number, height: number): string | undefined {
  if (!(width > 0 && height > 0)) return undefined;
  const scale = Math.min(1, REDUCED_LONG_SIDE / Math.max(width, height));
  const even = (side: number) => Math.max(2, Math.floor((side * scale) / 2) * 2);
  return `${even(width)}x${even(height)}`;
}

async function readReducedVideoSize(shell: AndroidShell, signal?: AbortSignal): Promise<string> {
  const wm = await shell(['wm', 'size'], signal);
  // `wm size` prints the override after the physical size, and the override is what is on screen.
  const match = [...wm.stdout.matchAll(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g)].at(-1);
  const size = match && reducedVideoSize(Number(match[1]), Number(match[2]));
  if (!size) {
    throw new AppError(
      'COMMAND_FAILED',
      'Unable to read the Android screen size for a smaller recording',
    );
  }
  return size;
}

/**
 * The recorder's own refusal text names an encoder that would not configure at this resolution
 * (`Unable to configure codec`, `Encoder failed`, `err=-38`). Only the host sees that text, so it
 * classifies it once here and everything above reads the typed `encoderRefused` detail.
 */
const ENCODER_REFUSAL =
  /unable to (?:configure|create|start) (?:codec|encoder)|encoder failed|configure(?:d)? .*codec|err=-38/i;

/**
 * Reads the recorder's bounded startup capture back and removes it. A message there means the
 * recorder wrote its own verdict before it exited, so `execFailureDetails` keeps it in details and
 * `normalizeError` surfaces it beside this message with `details.reason` naming the class of
 * failure. A recorder that is merely slow, or a capture the device never let us open, holds no
 * message: that is not a refusal, so it answers nothing and the caller keeps its neutral error.
 * A transport failure reads as no message, never as a second failure.
 */
async function readScreenrecordStartupFailure(
  shell: AndroidShell,
  remotePath: string,
  signal?: AbortSignal,
): Promise<AppError | undefined> {
  const startupLog = shellQuote(screenrecordStartupLogPath(remotePath));
  let stderr = '';
  try {
    const captured = await shell(
      [
        shellFragment(
          `head -c ${STARTUP_OUTPUT_LIMIT_BYTES} ${startupLog} 2>/dev/null; rm -f ${startupLog}`,
        ),
      ],
      signal,
    );
    // The command's own exit is rm's, so it answers 0 whenever the device ran it. A nonzero exit is
    // the call failing — adb could not reach the device, the shell was killed — and says nothing.
    if (captured.exitCode !== 0) return undefined;
    stderr = recorderStartupOutput(captured).trim();
  } catch {
    return undefined;
  }
  if (stderr.length === 0) return undefined;
  return new AppError(
    'COMMAND_FAILED',
    'Android screenrecord exited before it started recording',
    execFailureDetails(
      {
        stdout: '',
        stderr,
        // The recorder's own exit code was never observed, only its absence. Its message, not an
        // exit code, is the evidence here.
        exitCode: null,
      },
      {
        reason: ANDROID_SCREEN_RECORDING_REASONS.startupFailed.reason,
        encoderRefused: ENCODER_REFUSAL.test(stderr),
        remotePath,
        hint: 'Android refused the recorder at startup and its own message is in the details. Report that message to the device manufacturer; agent-device has no alternative Android recording backend.',
      },
    ),
  );
}

/**
 * The error for a launch that failed, with the recorder's own verdict preferred over the host's
 * wrap. Every failed start asks the capture once: a message there is the device's explanation and
 * earns the typed reason; no message keeps this host's neutral error. The read removes the capture;
 * the fallback discards it, so no failed launch leaves the file behind.
 */
async function screenrecordStartFailure(
  shell: AndroidShell,
  remotePath: string,
  neutralMessage: string,
  signal?: AbortSignal,
): Promise<Error> {
  const refusal = await readScreenrecordStartupFailure(shell, remotePath, signal);
  if (refusal) return refusal;
  await discardScreenrecordStartupCapture(shell, remotePath, signal);
  return new Error(neutralMessage);
}

/** Best-effort drop of a settled launch's capture, so a discard can never mask another error. */
async function discardScreenrecordStartupCapture(
  shell: AndroidShell,
  remotePath: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await shell(['rm', '-f', screenrecordStartupLogPath(remotePath)], signal);
  } catch {
    // The capture is diagnostics only; a device that will not remove it holds a few bytes.
  }
}

/**
 * What the read-back of the capture file answered. A transport that runs the device shell on a pty
 * merges the device's stderr into stdout, so the message can arrive on either stream.
 */
function recorderStartupOutput(captured: ScreenrecordStartupCapture): string {
  return captured.stdout.trim().length > 0 ? captured.stdout : captured.stderr;
}

async function inspectAndroidScreenRecordingProcess(
  shell: AndroidShell,
  expected: AndroidScreenRecordingProcessIdentity,
  signal?: AbortSignal,
): Promise<
  Readonly<{
    status: AndroidScreenRecordingProcessOwnership;
    process?: AndroidScreenRecordingProcessIdentity;
  }>
> {
  const presence = await probeAndroidProcessPresence(shell, expected.pid, signal);
  if (presence !== 'present') return { status: presence };
  const command = await shell(['cat', `/proc/${expected.pid}/cmdline`], signal);
  const stat = await shell(['cat', `/proc/${expected.pid}/stat`], signal);
  const identity = stat.exitCode === 0 ? parseProcIdentity(stat.stdout) : undefined;
  if (command.exitCode !== 0 || !identity) {
    return {
      status:
        (await probeAndroidProcessPresence(shell, expected.pid, signal)) === 'missing'
          ? 'missing'
          : 'uncertain',
    };
  }
  if (identity.state === 'Z') return { status: 'missing' };
  if (!matchesScreenRecordingCommand(command.stdout, expected.remotePath)) {
    return { status: 'ownership-lost' };
  }
  if (expected.startTime.length > 0 && expected.startTime !== identity.startTime) {
    return { status: 'foreign-writer' };
  }
  return {
    status: 'owned-alive',
    process: Object.freeze({
      pid: expected.pid,
      remotePath: expected.remotePath,
      startTime: identity.startTime,
    }),
  };
}

async function probeAndroidProcessPresence(
  shell: AndroidShell,
  pid: string,
  signal?: AbortSignal,
): Promise<'present' | 'missing' | 'uncertain'> {
  const result = await shell(['test', '-d', `/proc/${pid}`], signal);
  if (result.signal) return 'uncertain';
  if (result.exitCode === 0) return 'present';
  return result.exitCode === 1 && result.stderr.trim() === '' ? 'missing' : 'uncertain';
}

function matchesScreenRecordingCommand(commandLine: string, remotePath: string): boolean {
  const args = commandLine.split('\0').filter((value) => value.length > 0);
  const executable = args[0];
  return (
    executable !== undefined &&
    path.posix.basename(executable) === 'screenrecord' &&
    args.at(-1) === remotePath
  );
}

function parseProcIdentity(stat: string) {
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  const fieldsAfterCommand = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const startTime = fieldsAfterCommand[19];
  return startTime && /^\d+$/.test(startTime)
    ? { startTime, state: fieldsAfterCommand[0] }
    : undefined;
}
