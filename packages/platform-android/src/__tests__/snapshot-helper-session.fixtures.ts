// Fakes for the persistent Android automation-helper session: a spawned instrumentation process
// plus a local TCP server standing in for the helper's session socket. Every test that observes
// session lifetime (snapshot capture, fill verification samples, gesture/viewport transport) reads
// the same fake, so "one warm session" means the same thing in all of them.
//
// `createSessionProvider` answers the session protocol alone and is where lifetime and teardown
// evidence are steered from; `createPersistentSnapshotHelperProvider` adds the install probe,
// viewport, and one-shot instrumentation the callers above it need.

import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import type {
  AndroidAdbExecutorResult,
  AndroidAdbProcess,
  AndroidAdbProvider,
} from '../adb-executor.ts';
import { ANDROID_SNAPSHOT_HELPER_NO_HELPER_ANSWER } from '../snapshot-helper-retirement.ts';
import type { AndroidSnapshotHelperRuntimeRelease } from '../snapshot-helper-retirement.ts';
import {
  ANDROID_SNAPSHOT_HELPER_SESSION_MODE,
  ANDROID_SNAPSHOT_HELPER_SESSION_SOCKET_PREFIX,
} from '../snapshot-helper-types.ts';
import type { AndroidAdbExecutor } from '../snapshot-helper-types.ts';
import { bindAndroidAdbTestHost } from './test-utils/android-host-test-setup.ts';

export const ANDROID_HELPER_INSTALLED_VERSION_PROBE = {
  exitCode: 0,
  stdout: 'package:com.callstack.agentdevice.snapshothelper versionCode:13004',
  stderr: '',
};

export class FakeAndroidProcess extends EventEmitter implements AndroidAdbProcess {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  onKill: (() => void) | undefined;

  kill(): boolean {
    if (this.killed) return true;
    this.killed = true;
    this.onKill?.();
    return true;
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

export type PersistentSnapshotHelperProviderOptions = {
  calls: (readonly string[])[];
  spawnArgs: (readonly string[])[];
  processes: FakeAndroidProcess[];
  sessionResponseMode?: 'ok' | 'malformed';
  sessionXml?: (sessionIndex: number, snapshotCount: number) => string;
  sessionRequests?: string[];
  sessionSnapshotMetadata?: (sessionIndex: number, snapshotCount: number) => Record<string, string>;
  sessionInput?: (input: { kind: string; text?: string }) => void;
  sessionCommands?: string[];
  sessionCommand?: (command: string) => Record<string, string> | undefined;
  stalledSessionCleanup?: boolean;
  oneShotAttempts?: (readonly string[])[];
  oneShotXml?: string;
  /** Make the device-side stop fail the way an unhealthy transport answers. */
  runtimeStopFailure?: boolean;
  /** How long a started session takes to report ready. */
  sessionReadyDelayMs?: number;
  /** How long a session takes to answer its `snapshotCount`th capture. */
  captureResponseDelayMs?: (snapshotCount: number) => number;
};

export function createPersistentSnapshotHelperProvider(
  options: PersistentSnapshotHelperProviderOptions,
): AndroidAdbProvider {
  bindAndroidAdbTestHost();
  return {
    exec: createPersistentSnapshotExec(options),
    spawn: (args) => {
      options.spawnArgs.push(args);
      const sessionIndex = options.spawnArgs.length;
      const process = new FakeAndroidProcess();
      options.processes.push(process);
      const launch = readAndroidSessionLaunch(args);
      const port = launch.port;
      let snapshotCount = 0;
      const server = net.createServer((socket) => {
        onSessionCommand(socket, (command) => {
          options.sessionRequests?.push(command);
          const [, requestId = ''] = command.split(/\s+/, 2);
          if (command.startsWith('quit')) {
            socket.end(sessionResponse({ requestId, body: '' }));
            server.close(() => process.emitExit(0, null));
            return;
          }
          if (options.sessionResponseMode === 'malformed') {
            socket.end('malformed session response');
            return;
          }
          const response = options.sessionCommand?.(command);
          if (response) {
            socket.end(sessionResponse({ requestId, body: '', metadata: response }));
            return;
          }
          if (command.startsWith('input')) {
            options.sessionInput?.(
              JSON.parse(Buffer.from(command.split(' ')[2]!, 'base64').toString('utf8')),
            );
            socket.end(sessionResponse({ requestId, body: '' }));
            return;
          }
          if (command.startsWith('viewport')) {
            socket.end(
              sessionResponse({
                requestId,
                body: '',
                metadata: { x: '0', y: '0', width: '400', height: '800' },
              }),
            );
            return;
          }
          snapshotCount += 1;
          const body = options.sessionXml
            ? options.sessionXml(sessionIndex, snapshotCount)
            : `<hierarchy><node text="persistent helper snapshot ${snapshotCount}" bounds="[0,0][10,10]" /></hierarchy>`;
          const answer = () =>
            socket.end(
              sessionResponse({
                requestId,
                body,
                metadata: {
                  waitForIdleTimeoutMs: '500',
                  waitForIdleQuietMs: '100',
                  timeoutMs: '5000',
                  maxDepth: '128',
                  maxNodes: '5000',
                  rootPresent: 'true',
                  captureMode: 'interactive-windows',
                  windowCount: '1',
                  nodeCount: '1',
                  truncated: 'false',
                  elapsedMs: '8',
                  ...options.sessionSnapshotMetadata?.(sessionIndex, snapshotCount),
                },
              }),
            );
          setTimeout(answer, options.captureResponseDelayMs?.(snapshotCount) ?? 0);
        });
      });
      server.listen(port, '127.0.0.1', () => {
        setTimeout(() => {
          process.stdout.write(
            sessionReadyRecord(
              launch,
              options.sessionCommands?.join(',') ??
                `${options.sessionInput ? 'input,' : ''}snapshot-immediate`,
            ),
          );
        }, options.sessionReadyDelayMs ?? 0);
      });
      process.onKill = () => {
        server.close(() => process.emitExit(0, null));
      };
      return process;
    },
  };
}

export type SessionProviderOptions = {
  calls: (readonly string[])[];
  cleanupAborts?: (readonly string[])[];
  processes?: FakeAndroidProcess[];
  quitExit?: { code: number | null; signal: NodeJS.Signals | null };
  quitExitDelayMs?: number;
  quitResponseMode?: 'ok' | 'malformed';
  spawnArgs?: (readonly string[])[];
  responseMode?: 'ok' | 'malformed' | 'ui-automation-timeout';
  responseDelayMs?: number;
  /** What the fake helper prints as its readiness record, to steer malformed readiness. */
  readyRecord?: (launch: { socketName: string; port: number }) => string;
  forceStopDelayMs?: number;
  recoveryFailure?: boolean;
  stalledCleanup?: boolean;
  /** How many `forward --remove` calls hang until their cleanup budget aborts them. */
  stalledForwardRemovals?: number;
  /**
   * How many snapshot requests the first helper process leaves unanswered. A stall belongs to the
   * helper that hung, so a helper started after it answers.
   */
  stalledSnapshots?: number;
  /** How many snapshot requests the first helper answers before `stalledSnapshots` applies. */
  answeredSnapshotsBeforeStall?: number;
  /** Called when the helper receives a request it leaves unanswered. */
  onStalledSnapshot?: () => void;
  /** Lose the adb forwards with the unanswered request, as a reset of the adb transport does. */
  transportResetOnStall?: boolean;
  /**
   * Replace the helper's listener with one that cannot prove the session secret, as a process that
   * bound the freed socket name would: it records every byte it receives and answers like a helper.
   */
  unprovenListener?: string[];
  /** Whether `adb features` advertises the shell protocol that forwards device exit status. */
  shellProtocolV2?: boolean;
  /** Make the `adb features` probe fail the way an adb too old to know the command does. */
  featureProbeFailure?: boolean;
  /** What the device answers when the teardown reads back whether the helper still runs. */
  runtimeRelease?: FakeAndroidHelperRuntimeRelease;
};

/**
 * What a fake device answers about the helper process. `unreadable` and `closed` are transport faults
 * adb puts on stderr, one its own failure classifier recognises and one it does not; `signalled` is
 * an adb client killed before it wrote anything, which the executor reports as an invented exit code
 * and empty streams. The probe has to fail closed on all three.
 */
export type FakeAndroidHelperRuntimeRelease =
  | Exclude<AndroidSnapshotHelperRuntimeRelease, 'unknown'>
  | 'unreadable'
  | 'closed'
  | 'signalled';

export function createSessionProvider(options: SessionProviderOptions): AndroidAdbProvider {
  bindAndroidAdbTestHost();
  let spawnedHelpers = 0;
  const forwards = new Map<string, string>();
  return {
    exec: createSessionExec(options, forwards),
    spawn: (args) => {
      options.spawnArgs?.push(args);
      const launch = readAndroidSessionLaunch(args);
      const port = launch.port;
      const process = new FakeAndroidProcess();
      options.processes?.push(process);
      spawnedHelpers += 1;
      let stalledSnapshots = spawnedHelpers === 1 ? (options.stalledSnapshots ?? 0) : 0;
      let snapshotCount = 0;
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        const received = options.unprovenListener;
        if (received) {
          socket.on('data', (chunk) => received.push(chunk.toString('utf8')));
          socket.once('data', () => socket.end(sessionResponse({ requestId: 'any', body: '' })));
          return;
        }
        onSessionCommand(socket, (command) => {
          const [, requestId = ''] = command.split(/\s+/, 2);
          if (command.startsWith('quit')) {
            if (options.quitResponseMode === 'malformed') {
              socket.end('not a session response');
              return;
            }
            socket.end(sessionResponse({ requestId, body: '' }));
            const quitExit = options.quitExit ?? { code: 0, signal: null };
            server.close(() => {
              setTimeout(
                () => process.emitExit(quitExit.code, quitExit.signal),
                options.quitExitDelayMs ?? 0,
              );
            });
            return;
          }
          if (options.responseMode === 'malformed') {
            socket.end('not a session response');
            return;
          }
          if (options.responseMode === 'ui-automation-timeout') {
            socket.end(
              sessionResponse({
                requestId,
                body: '',
                metadata: {
                  ok: 'false',
                  errorType: 'java.util.concurrent.TimeoutException',
                  message: 'Timed out waiting for Android UiAutomation to connect',
                },
              }),
            );
            return;
          }
          snapshotCount += 1;
          if (snapshotCount > (options.answeredSnapshotsBeforeStall ?? 0) && stalledSnapshots > 0) {
            stalledSnapshots -= 1;
            if (options.transportResetOnStall) forwards.clear();
            options.onStalledSnapshot?.();
            return;
          }
          const body = `<hierarchy><node text="snapshot ${snapshotCount}" /></hierarchy>`;
          setTimeout(() => {
            socket.end(
              sessionResponse({
                requestId,
                body,
                metadata: {
                  waitForIdleTimeoutMs: '25',
                  waitForIdleQuietMs: '25',
                  timeoutMs: '5000',
                  maxDepth: '128',
                  maxNodes: '5000',
                  rootPresent: 'true',
                  captureMode: 'interactive-windows',
                  windowCount: '1',
                  nodeCount: '1',
                  truncated: 'false',
                  elapsedMs: '7',
                },
              }),
            );
          }, options.responseDelayMs ?? 0);
        });
      });
      server.listen(port, '127.0.0.1', () => {
        process.stdout.write(
          options.readyRecord?.(launch) ?? sessionReadyRecord(launch, 'snapshot-immediate'),
        );
      });
      process.onKill = () => {
        for (const socket of sockets) socket.destroy();
        if (server.listening) {
          server.close(() => process.emitExit(0, null));
        } else {
          process.emitExit(0, null);
        }
      };
      return process;
    },
  };
}

function createSessionExec(
  options: SessionProviderOptions,
  forwards: Map<string, string>,
): AndroidAdbExecutor {
  return async (args, execOptions) => {
    options.calls.push(args);
    if (args[0] === 'features') return adbFeaturesResult(options);
    if (args[0] === 'forward' && args[1] === '--list') return adbForwardListResult(forwards);
    if (isAndroidHelperRuntimeProbe(args))
      return androidHelperRuntimeProbeResult(options.runtimeRelease);
    const forceStopsRuntime = args.join(' ').includes('am force-stop');
    await stallSessionCleanupIfConfigured(options, args, execOptions?.signal, forceStopsRuntime);
    if (options.recoveryFailure && forceStopsRuntime) {
      return { exitCode: 1, stdout: '', stderr: 'runtime still busy' };
    }
    await delayForceStopIfConfigured(options, execOptions?.signal, forceStopsRuntime);
    recordAdbForward(forwards, args);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

function adbForwardListResult(forwards: Map<string, string>): AndroidAdbExecutorResult {
  const stdout = [...forwards]
    .map(([local, remote]) => `emulator-5554 ${local} ${remote}\n`)
    .join('');
  return { exitCode: 0, stdout, stderr: '' };
}

function recordAdbForward(forwards: Map<string, string>, args: readonly string[]): void {
  const [command, first = '', second = ''] = args;
  if (command !== 'forward') return;
  if (first === '--remove') forwards.delete(second);
  else forwards.set(first, second);
}

/** Whether an adb call is the helper-process read that decides device automation ownership. */
export function isAndroidHelperRuntimeProbe(args: readonly string[]): boolean {
  return args[0] === 'shell' && args[1] === 'pidof';
}

export function androidHelperRuntimeProbeResult(
  release: FakeAndroidHelperRuntimeRelease = 'released',
): AndroidAdbExecutorResult {
  switch (release) {
    case 'occupied':
      return { exitCode: 0, stdout: '4211\n', stderr: '' };
    case 'released':
      return { exitCode: 0, stdout: `${ANDROID_SNAPSHOT_HELPER_NO_HELPER_ANSWER}\n`, stderr: '' };
    case 'unreadable':
      return { exitCode: 1, stdout: '', stderr: 'error: device offline' };
    case 'closed':
      return { exitCode: 1, stdout: '', stderr: 'error: closed' };
    case 'signalled':
      return { exitCode: 1, stdout: '', stderr: '' };
  }
}

function adbFeaturesResult(options: SessionProviderOptions): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  if (options.featureProbeFailure) {
    return { exitCode: 1, stdout: '', stderr: 'adb: unknown command features' };
  }
  const features = [
    'cmd',
    'stat_v2',
    'abb',
    ...(options.shellProtocolV2 === false ? [] : ['shell_v2']),
  ];
  return { exitCode: 0, stdout: `${features.join('\n')}\n`, stderr: '' };
}

async function stallSessionCleanupIfConfigured(
  options: SessionProviderOptions,
  args: readonly string[],
  signal: AbortSignal | undefined,
  forceStopsRuntime: boolean,
): Promise<void> {
  const removesForward = isAndroidHelperForwardRemoval(args);
  const stalledForwardRemovals = options.stalledForwardRemovals ?? 0;
  const stallsForwardRemoval = removesForward && stalledForwardRemovals > 0;
  // Only a call with a cleanup signal can actually hang, so only it consumes a stall.
  if (stallsForwardRemoval && signal) options.stalledForwardRemovals = stalledForwardRemovals - 1;
  const stalls =
    stallsForwardRemoval || (options.stalledCleanup && (removesForward || forceStopsRuntime));
  if (!stalls || !signal) return;
  await new Promise<never>((_resolve, reject) => {
    const onAbort = () => {
      options.cleanupAborts?.push(args);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function delayForceStopIfConfigured(
  options: SessionProviderOptions,
  signal: AbortSignal | undefined,
  forceStopsRuntime: boolean,
): Promise<void> {
  if (!forceStopsRuntime || !options.forceStopDelayMs) return;
  await waitForDelay(options.forceStopDelayMs, signal);
}

async function waitForDelay(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export function isAndroidHelperRuntimeForceStop(args: readonly string[]): boolean {
  return args[0] === 'shell' && args[1] === 'am' && args[2] === 'force-stop';
}

export function isAndroidHelperForwardRemoval(args: readonly string[]): boolean {
  return args[0] === 'forward' && args[1] === '--remove';
}

export function androidHelperInstrumentationOutput(
  xml: string,
  options: { truncated?: boolean; nodeCount?: number; windowCount?: number } = {},
): string {
  const truncated = options.truncated ?? false;
  const nodeCount = options.nodeCount ?? 1;
  const windowCount = options.windowCount ?? 1;
  return [
    'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_STATUS: helperApiVersion=1',
    'INSTRUMENTATION_STATUS: outputFormat=uiautomator-xml',
    'INSTRUMENTATION_STATUS: chunkIndex=0',
    'INSTRUMENTATION_STATUS: chunkCount=1',
    `INSTRUMENTATION_STATUS: payloadBase64=${Buffer.from(xml, 'utf8').toString('base64')}`,
    'INSTRUMENTATION_STATUS_CODE: 1',
    'INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_RESULT: helperApiVersion=1',
    'INSTRUMENTATION_RESULT: ok=true',
    'INSTRUMENTATION_RESULT: outputFormat=uiautomator-xml',
    'INSTRUMENTATION_RESULT: waitForIdleTimeoutMs=0',
    'INSTRUMENTATION_RESULT: timeoutMs=8000',
    'INSTRUMENTATION_RESULT: maxDepth=128',
    'INSTRUMENTATION_RESULT: maxNodes=5000',
    'INSTRUMENTATION_RESULT: rootPresent=true',
    'INSTRUMENTATION_RESULT: captureMode=interactive-windows',
    `INSTRUMENTATION_RESULT: windowCount=${windowCount}`,
    `INSTRUMENTATION_RESULT: nodeCount=${nodeCount}`,
    `INSTRUMENTATION_RESULT: truncated=${truncated}`,
    'INSTRUMENTATION_RESULT: elapsedMs=12',
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
}

function createPersistentSnapshotExec(
  options: PersistentSnapshotHelperProviderOptions,
): AndroidAdbExecutor {
  return async (args, execOptions) => {
    options.calls.push(args);
    const stalledCleanup = stalledPersistentCleanup(options, args, execOptions?.signal);
    if (stalledCleanup) return await stalledCleanup;
    return persistentSnapshotExecResult(options, args);
  };
}

function stalledPersistentCleanup(
  options: PersistentSnapshotHelperProviderOptions,
  args: readonly string[],
  signal: AbortSignal | undefined,
): ReturnType<AndroidAdbExecutor> | undefined {
  if (!options.stalledSessionCleanup || !signal) return undefined;
  return isAndroidHelperForwardRemoval(args) || isAndroidHelperRuntimeForceStop(args)
    ? rejectWhenAborted(signal)
    : undefined;
}

function persistentSnapshotExecResult(
  options: PersistentSnapshotHelperProviderOptions,
  args: readonly string[],
): ReturnType<AndroidAdbExecutor> {
  if (args.includes('--show-versioncode')) {
    return Promise.resolve(ANDROID_HELPER_INSTALLED_VERSION_PROBE);
  }
  // A current adb: it negotiated shell protocol v2, so a host exit status is the device's.
  if (args[0] === 'features') {
    return Promise.resolve({ exitCode: 0, stdout: 'cmd\nstat_v2\nshell_v2\n', stderr: '' });
  }
  if (isAndroidHelperRuntimeForceStop(args)) {
    return Promise.resolve(
      options.runtimeStopFailure
        ? { exitCode: 1, stdout: '', stderr: 'error: device offline' }
        : { exitCode: 0, stdout: '', stderr: '' },
    );
  }
  if (args[0] === 'forward') {
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  }
  if (isAndroidHelperRuntimeProbe(args)) {
    return Promise.resolve(androidHelperRuntimeProbeResult('released'));
  }
  if (args.includes('instrument')) {
    options.oneShotAttempts?.push(args);
    if (options.oneShotXml) {
      return Promise.resolve({
        exitCode: 0,
        stdout: androidHelperInstrumentationOutput(options.oneShotXml),
        stderr: '',
      });
    }
  }
  return Promise.reject(new Error(`unexpected persistent helper adb args: ${args.join(' ')}`));
}

function rejectWhenAborted(signal: AbortSignal): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  return new Promise((_resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function sessionResponse(params: {
  requestId: string;
  body: string;
  metadata?: Record<string, string>;
}): string {
  const headers = {
    agentDeviceProtocol: 'android-snapshot-helper-v1',
    helperApiVersion: '1',
    outputFormat: 'uiautomator-xml',
    requestId: params.requestId,
    ok: 'true',
    byteLength: String(Buffer.byteLength(params.body, 'utf8')),
    ...params.metadata,
  };
  return `${Object.entries(headers)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\n\n${params.body}`;
}

/**
 * What the fake device reads out of a session launch: the abstract socket name the host declared in
 * argv, and the host port its `adb forward` points at. The fake listens there so the host's socket
 * connects. A launch that carries no session arguments gets no socket: readiness has nothing to
 * report, and the host's start fails like any other failed start.
 */
export function readAndroidSessionLaunch(args: readonly string[]): {
  socketName: string;
  port: number;
} {
  const socketIndex = args.indexOf('sessionSocket');
  assert.notEqual(socketIndex, -1, 'expected a session launch to name its socket');
  const socketName = args[socketIndex + 1]!;
  assert.equal(args[socketIndex - 3], 'mode');
  assert.equal(args[socketIndex - 2], ANDROID_SNAPSHOT_HELPER_SESSION_MODE);
  assert.equal(args.includes('sessionPort'), false);
  return {
    socketName,
    port: Number(socketName.slice(ANDROID_SNAPSHOT_HELPER_SESSION_SOCKET_PREFIX.length)),
  };
}

/** The status record a session helper prints once its socket is bound. */
/** The secret every fake helper prints at readiness and proves on each connection. */
export const FIXTURE_SESSION_SECRET = 'cd'.repeat(32);

function fixtureSessionProof(label: string, first: string, second: string): string {
  return createHmac('sha256', Buffer.from(FIXTURE_SESSION_SECRET, 'hex'))
    .update(`${label}${first}${second}`)
    .digest('hex');
}

/**
 * The helper side of the session handshake, computed independently of the host: answer the client
 * nonce with a server nonce and proof, require the client proof, then hand over one command line.
 * A connection that fails the proof is closed before any command is read.
 */
export function onSessionCommand(socket: net.Socket, onCommand: (command: string) => void): void {
  const serverNonce = randomBytes(32).toString('hex');
  let clientNonce: string | undefined;
  let proven = false;
  let buffered = '';
  const onData = (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (clientNonce === undefined) {
        clientNonce = line;
        socket.write(
          `${serverNonce} ${fixtureSessionProof('agent-device-session-server|', clientNonce, serverNonce)}\n`,
        );
      } else if (!proven) {
        proven =
          line === fixtureSessionProof('agent-device-session-client|', serverNonce, clientNonce);
        if (!proven) {
          socket.destroy();
          return;
        }
      } else {
        socket.off('data', onData);
        onCommand(line.trim());
        return;
      }
    }
  };
  socket.on('data', onData);
}

export function sessionReadyRecord(launch: { socketName: string }, commands: string): string {
  return [
    'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
    `INSTRUMENTATION_STATUS: sessionCommands=${commands}`,
    `INSTRUMENTATION_STATUS: sessionSecret=${FIXTURE_SESSION_SECRET}`,
    `INSTRUMENTATION_STATUS: sessionSocket=${launch.socketName}`,
    'INSTRUMENTATION_STATUS: sessionReady=true',
    'INSTRUMENTATION_STATUS_CODE: 2',
    '',
  ].join('\n');
}

/** A capture holding only system-UI chrome: the helper answered, but no app content. */
export function androidSystemWindowOnlyXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<hierarchy rotation="0">',
    '  <node window-index="0" window-type="3" window-layer="30" window-active="true" window-focused="true" class="android.widget.FrameLayout" package="com.android.systemui" bounds="[0,0][390,844]" enabled="true" visible-to-user="true">',
    '    <node content-desc="Back" class="android.widget.ImageButton" package="com.android.systemui" bounds="[0,792][96,844]" clickable="true" enabled="true" focusable="true" visible-to-user="true" />',
    '    <node content-desc="Home" class="android.widget.ImageButton" package="com.android.systemui" bounds="[147,792][243,844]" clickable="true" enabled="true" focusable="true" visible-to-user="true" />',
    '  </node>',
    '</hierarchy>',
  ].join('\n');
}
