import fs from 'node:fs';
import path from 'node:path';
import { likelyPlayableMp4Container } from './harness.ts';
import {
  manifestPath,
  parseManifestWrite,
  type AndroidRecordingManifestFixture,
} from './android-recording-manifest-fixtures.ts';
import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';

export type PullCall = { remotePath: string; localPath: string };

type NativeProcess = {
  remotePath: string;
  startTime: string;
  alive: boolean;
  executable?: string;
};
type ProviderState = {
  manifests: Map<string, AndroidRecordingManifestFixture>;
  processes: Map<string, NativeProcess>;
  pulls: number;
  /** Presence checks answered for the recorder this provider launched, so one can be the last. */
  launchedRecorderPresenceChecks: number;
  /** Recording files the device removed; a new recorder writing one again brings it back. */
  removedFiles: Set<string>;
};
/**
 * A live process the Android kernel placed on a previously recorded pid: unrelated by default, or a
 * replacement `screenrecord` writing the same remote path.
 */
export type ReusedAndroidRecordingPid = {
  pid: string;
  startTime: string;
  role?: 'unrelated' | 'replacement-recorder';
};

export function createAndroidRecordingProvider(params: {
  manifests?: readonly AndroidRecordingManifestFixture[];
  calls: string[][];
  pulls?: PullCall[];
  onPull?: (remotePath: string, localPath: string, count: number) => void;
  deadPids?: readonly string[];
  reusedPids?: readonly ReusedAndroidRecordingPid[];
  /**
   * The device refuses every launch: `screenrecord` writes this message to its stderr and exits 1
   * before it produces a frame, exactly as a device whose policy denies the recorder does.
   */
  refusedStartupMessage?: string;
  /**
   * The recorder survives the launch probe and dies before readiness: the artifact stays empty and
   * the process is gone from the second presence check on. This is the start that only the capture
   * file can explain.
   */
  recorderDiesBeforeReadiness?: boolean;
}): AndroidAdbProvider {
  const state = createProviderState(params.manifests, params.deadPids, params.reusedPids);
  return {
    exec: async (args) => respondToCommand(args, params, state),
  };
}

function createProviderState(
  initialManifests: readonly AndroidRecordingManifestFixture[] = [],
  deadPids: readonly string[] = [],
  reusedPids: readonly ReusedAndroidRecordingPid[] = [],
): ProviderState {
  const state: ProviderState = {
    manifests: new Map(),
    processes: new Map(),
    pulls: 0,
    launchedRecorderPresenceChecks: 0,
    removedFiles: new Set(),
  };
  for (const manifest of initialManifests) {
    state.manifests.set(manifestPath(manifest), manifest);
    addManifestProcesses(manifest, state.processes, deadPids);
  }
  for (const reused of reusedPids) reusePid(reused, state.processes);
  return state;
}

function reusePid(reused: ReusedAndroidRecordingPid, processes: Map<string, NativeProcess>): void {
  processes.set(reused.pid, {
    remotePath: processes.get(reused.pid)?.remotePath ?? '',
    startTime: reused.startTime,
    alive: true,
    executable:
      reused.role === 'replacement-recorder'
        ? '/system/bin/screenrecord'
        : '/system/bin/servicemanager',
  });
}

function respondToCommand(
  args: readonly string[],
  params: Parameters<typeof createAndroidRecordingProvider>[0],
  state: ProviderState,
) {
  params.calls.push([...args]);
  const pull = respondToPull(args, params, state);
  if (pull) return pull;
  if (args.join(' ') === 'shell getprop sys.boot_completed') return ok('1\n');
  const response =
    args[0] === 'shell' ? respondToShellCommand(args.slice(1).join(' '), params, state) : undefined;
  if (response) return response;
  throw new Error(`Unhandled Android recording provider command: ${args.join(' ')}`);
}

function respondToPull(
  args: readonly string[],
  params: Parameters<typeof createAndroidRecordingProvider>[0],
  state: ProviderState,
) {
  const [operation, remotePath, localPath] = args;
  if (operation !== 'pull' || !remotePath || !localPath) return undefined;
  state.pulls += 1;
  params.pulls?.push({ remotePath, localPath });
  if (params.onPull) params.onPull(remotePath, localPath, state.pulls);
  else fs.writeFileSync(localPath, likelyPlayableMp4Container());
  return ok();
}

function respondToShellCommand(
  command: string,
  params: Parameters<typeof createAndroidRecordingProvider>[0],
  state: ProviderState,
) {
  return (
    respondToManifestCommand(command, state) ??
    respondToStartupCaptureCommand(command, params) ??
    respondToProcessCommand(command, params, state) ??
    respondToScreenrecordCommand(command, params, state) ??
    respondToArtifactCommand(command, params, state)
  );
}

function respondToManifestCommand(command: string, state: ProviderState) {
  const target = findManifestTarget(command);
  if (target) return respondToManifestTarget(command, target, state.manifests);
  const written = command.startsWith('printf %s ') ? parseManifestWrite(command) : undefined;
  if (!written) return undefined;
  state.manifests.set(written.path, written.manifest);
  addManifestProcesses(written.manifest, state.processes);
  return ok();
}

function findManifestTarget(command: string): string | undefined {
  for (const prefix of ['test -e ', 'cat ', 'rm -f ']) {
    const target = shellPath(command, prefix);
    if (target?.endsWith('/agent-device-recording-active.json')) return target;
  }
  return undefined;
}

function respondToManifestTarget(
  command: string,
  target: string,
  manifests: Map<string, AndroidRecordingManifestFixture>,
) {
  if (command.startsWith('test -e ')) return manifests.has(target) ? ok() : missing();
  if (command.startsWith('cat '))
    return manifests.has(target) ? ok(JSON.stringify(manifests.get(target))) : missing();
  manifests.delete(target);
  return ok();
}

function respondToProcessCommand(
  command: string,
  params: Parameters<typeof createAndroidRecordingProvider>[0],
  state: ProviderState,
) {
  return (
    respondToProcessList(command, state.processes) ??
    respondToProcessDirectory(command, params, state) ??
    respondToProcessMetadata(command, state.processes) ??
    respondToProcessSignal(command, state.processes)
  );
}

function respondToProcessList(command: string, processes: Map<string, NativeProcess>) {
  if (command !== 'ps -A -o pid=,name=') return undefined;
  const alive = [...processes.entries()]
    .filter(([, nativeProcess]) => nativeProcess.alive)
    .map(
      ([pid, nativeProcess]) =>
        `${pid} ${path.basename(nativeProcess.executable ?? '/system/bin/screenrecord')}`,
    );
  // A device always runs init, which no recording scan reads.
  return ok(`1 init\n${alive.map((row) => `${row}\n`).join('')}`);
}

function respondToProcessDirectory(
  command: string,
  params: Parameters<typeof createAndroidRecordingProvider>[0],
  state: ProviderState,
) {
  const directory = /^test -d \/proc\/(\d+)$/.exec(command);
  const [, directoryPid] = directory ?? [];
  if (!directoryPid) return undefined;
  // A recorder that survives the launch probe and dies before readiness answers: the first presence
  // check, the launch's own, finds it alive, and every later one finds it gone.
  if (params.recorderDiesBeforeReadiness && directoryPid === '4321') {
    const launchedRecorder = state.processes.get('4321');
    if (launchedRecorder) {
      if (state.launchedRecorderPresenceChecks === 0) state.launchedRecorderPresenceChecks = 1;
      else launchedRecorder.alive = false;
    }
  }
  return state.processes.get(directoryPid)?.alive ? ok() : missing();
}

function respondToProcessMetadata(command: string, processes: Map<string, NativeProcess>) {
  const proc = /^cat \/proc\/(\d+)\/(stat|cmdline)$/.exec(command);
  const [, pid, field] = proc ?? [];
  if (pid && (field === 'stat' || field === 'cmdline')) return processResult(processes, pid, field);
  return undefined;
}

function respondToProcessSignal(command: string, processes: Map<string, NativeProcess>) {
  const kill = /^kill -(?:2|9) (\d+)$/.exec(command);
  const [, killPid] = kill ?? [];
  if (!killPid) return undefined;
  const nativeProcess = processes.get(killPid);
  if (nativeProcess) nativeProcess.alive = false;
  return nativeProcess ? ok() : missing();
}

function respondToScreenrecordCommand(
  command: string,
  params: Parameters<typeof createAndroidRecordingProvider>[0],
  state: ProviderState,
) {
  if (!command.startsWith('screenrecord --bit-rate ')) return undefined;
  const remotePath = command.match(
    /(\/(?:sdcard|data\/local\/tmp)\/agent-device-recording-\d+\.mp4)/,
  )?.[1];
  if (!remotePath) return missing();
  if (params.refusedStartupMessage !== undefined && !params.recorderDiesBeforeReadiness) {
    // The launch answers its marker line with the recorder's pid; the device then refuses the
    // recorder, which exits before the presence probe ever looks at it.
    return ok('agent-device-screenrecord-pid:4321\n');
  }
  state.launchedRecorderPresenceChecks = 0;
  state.removedFiles.delete(remotePath);
  state.processes.set('4321', { remotePath, startTime: '101', alive: true });
  return ok('agent-device-screenrecord-pid:4321\n');
}

/**
 * The bounded read-back of the recorder's startup capture file, a sibling of the artifact. It
 * answers the refused message; the host removes the capture in the same command.
 */
function respondToStartupCaptureCommand(
  command: string,
  params: Parameters<typeof createAndroidRecordingProvider>[0],
) {
  if (!command.startsWith("head -c 1000 '/")) return undefined;
  return ok(params.refusedStartupMessage ?? '');
}

function respondToArtifactCommand(
  command: string,
  params: Parameters<typeof createAndroidRecordingProvider>[0],
  state: ProviderState,
) {
  // The device's own files: a removal it performed shows as absence afterwards.
  for (const prefix of ['test -e ', 'rm -f ']) {
    const target = shellPath(command, prefix);
    if (!target || !(isRecordingArtifactPath(target) || isStartupCapturePath(target))) continue;
    if (prefix === 'rm -f ') state.removedFiles.add(target);
    return prefix === 'test -e ' && state.removedFiles.has(target) ? missing() : ok();
  }
  const target = shellPath(command, 'stat -c %s ');
  if (!target || !isRecordingArtifactPath(target)) return undefined;
  // A recorder that dies before readiness never wrote a frame, so the artifact stays empty.
  return ok(params.recorderDiesBeforeReadiness ? '0\n' : '2048\n');
}

function isRecordingArtifactPath(path: string): boolean {
  return /^\/(?:sdcard|data\/local\/tmp)\/agent-device-recording-\d+\.mp4$/.test(path);
}

function isStartupCapturePath(path: string): boolean {
  return /^\/(?:sdcard|data\/local\/tmp)\/agent-device-recording-\d+\.mp4\.err$/.test(path);
}

function addManifestProcesses(
  manifest: AndroidRecordingManifestFixture,
  processes: Map<string, NativeProcess>,
  deadPids: readonly string[] = [],
): void {
  for (const chunk of manifest.chunks) {
    processes.set(chunk.remotePid, {
      remotePath: chunk.remotePath,
      startTime: chunk.remoteStartTime,
      alive: !deadPids.includes(chunk.remotePid),
    });
  }
}

function processResult(
  processes: Map<string, NativeProcess>,
  pid: string,
  field: 'stat' | 'cmdline',
) {
  const nativeProcess = processes.get(pid);
  if (!nativeProcess?.alive) return missing();
  const executable = nativeProcess.executable ?? '/system/bin/screenrecord';
  return field === 'stat'
    ? ok(
        `${pid} (${path.posix.basename(executable)}) S ${Array.from({ length: 18 }, () => '0').join(' ')} ${nativeProcess.startTime}`,
      )
    : ok(
        [
          executable,
          ...(executable === '/system/bin/screenrecord'
            ? ['--bit-rate', '8000000', nativeProcess.remotePath]
            : []),
          '',
        ].join('\0'),
      );
}

function shellPath(command: string, prefix: string): string | undefined {
  if (!command.startsWith(prefix)) return undefined;
  const value = command.slice(prefix.length).trim();
  return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value;
}

function ok(stdout = '') {
  return { stdout, stderr: '', exitCode: 0 };
}

function missing() {
  return { stdout: '', stderr: '', exitCode: 1 };
}
