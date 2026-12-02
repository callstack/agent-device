import { createHash } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { runCmdBackground } from '@agent-device/host-kit/command';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  accessHostFile,
  chmodHostFile,
  ensureHostDirectory,
  hostFileExistsSync,
  hostFileStat,
  hostHomeDirectoryFromEnv,
  makeHostTemporaryDirectory,
  readHostBinaryFile,
  readHostTextFile,
  removeHostPath,
  writeHostBinaryFile,
} from '@agent-device/host-kit/host-file';
import { hostProcessId, signalProcessGroupBestEffort } from '@agent-device/host-kit/process';
import { emitDiagnostic, withDiagnosticTimer } from '@agent-device/host-kit/diagnostics';
import { findProjectRoot } from '@agent-device/host-kit/version';
import { snapshotSourceError } from './errors.ts';
import type { SnapshotSourceHost, SnapshotSourceProcess, SnapshotSourceSocket } from './types.ts';
import { readSnapshotTargetProcessStartTime } from '../snapshot-process.ts';
import { buildSimctlArgsForAddress, type SimulatorAddress } from '../core/simctl.ts';

const BRIDGE_IDLE_TIMEOUT_SECONDS = 60;
const MAX_PROCESS_LOG_BYTES = 64 * 1024;
const SNAPSHOT_SOCKET_ROOT = '/tmp';

export function createSnapshotSourceHost(host: HostEnvironment): SnapshotSourceHost {
  return {
    projectRoot: findProjectRoot,
    processId: hostProcessId,
    exists: hostFileExistsSync,
    stat: hostFileStat,
    access: accessHostFile,
    stageBridge: (bytes, digest) => stageBridge(host, bytes, digest),
    readText: readHostTextFile,
    readBinary: readHostBinaryFile,
    ensureDirectory: ensureHostDirectory,
    remove: removeHostPath,
    start: (simulator, bridgePath, socketPath, options) =>
      startSnapshotBridge(host, simulator, bridgePath, socketPath, options),
    connect: connectSnapshotBridge,
    emitDiagnostic,
    withDiagnosticTimer,
    readTargetProcessStartTime: readSnapshotTargetProcessStartTime,
  };
}

async function stageBridge(host: HostEnvironment, bytes: Uint8Array, binarySha256: string) {
  const home = hostHomeDirectoryFromEnv(host.env);
  if (!home) throw new Error('No home directory for the snapshot bridge staging root');
  const root = path.join(home, '.agent-device', 'snapshot-bridge');
  const { admitPrivateRoot } = await import('@agent-device/host-kit/file');
  const admission = admitPrivateRoot({ rootPath: root, mode: 'establish' });
  if (admission.status === 'refused') {
    throw new Error(
      `Snapshot bridge staging refused at ${admission.component}: ${admission.exposure}`,
    );
  }
  const directory = await makeHostTemporaryDirectory('guest-', root);
  const binaryPath = path.join(directory, binarySha256);
  try {
    await writeHostBinaryFile(binaryPath, bytes);
    await chmodHostFile(binaryPath, 0o500);
    return { path: binaryPath, binarySha256, directory };
  } catch (error) {
    await removeHostPath(directory);
    throw error;
  }
}

function startSnapshotBridge(
  host: HostEnvironment,
  simulator: SimulatorAddress,
  bridgePath: string,
  socketPath: string,
  options: { signal?: AbortSignal } = {},
): SnapshotSourceProcess {
  if (options.signal?.aborted) {
    throw snapshotSourceError('cancelled', 'abort-signal');
  }
  // The bridge outlives this call, so it gets its environment and directory as plain values.
  const { env, cwd } = host;
  const started = runCmdBackground(
    'xcrun',
    buildSimctlArgsForAddress(simulator, [
      'spawn',
      simulator.udid,
      bridgePath,
      'serve',
      socketPath,
      '--idle-timeout',
      String(BRIDGE_IDLE_TIMEOUT_SECONDS),
      '--exit-on-disconnect',
      'false',
    ]),
    {
      allowFailure: true,
      captureOutput: false,
      detached: true,
      env,
      cwd,
    },
  );
  const pid = started.child.pid ?? 0;
  if (pid <= 0) {
    throw snapshotSourceError('transport-failure', 'bridge-process-pid-missing');
  }

  let log = '';
  started.child.stderr?.setEncoding('utf8');
  started.child.stderr?.on('data', (chunk: string | Buffer) => {
    log = appendBoundedLog(log, String(chunk));
  });

  return {
    pid,
    wait: started.wait,
    isAlive: () => started.child.exitCode === null && started.child.signalCode === null,
    signal: (signal) => {
      if (!signalProcessGroupBestEffort(pid, signal)) {
        started.child.kill(signal);
      }
    },
    readLog: () => log,
  };
}

async function connectSnapshotBridge(
  socketPath: string,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<SnapshotSourceSocket> {
  if (options.signal?.aborted) {
    throw snapshotSourceError('cancelled', 'abort-signal');
  }
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
  return await new Promise<SnapshotSourceSocket>((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    let connected = false;
    let settled = false;
    const timer = setTimeout(() => {
      finish(snapshotSourceError('timeout', 'bridge-connect-timeout'));
      socket.destroy();
    }, timeoutMs);
    const onAbort = () => {
      finish(snapshotSourceError('cancelled', 'abort-signal'));
      socket.destroy();
    };
    const onConnect = () => {
      connected = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.setTimeout(0);
      resolve(socket);
    };
    const onError = (error: Error) => {
      finish(error);
      socket.destroy();
    };
    const onClose = () => {
      socket.off('error', onError);
      if (!connected)
        finish(snapshotSourceError('transport-failure', 'bridge-closed-before-connect'));
    };
    const finish = (error: unknown) => {
      if (settled || connected) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.off('connect', onConnect);
      socket.off('error', onError);
      socket.off('close', onClose);
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.on('error', onError);
    socket.once('close', onClose);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });
}

function appendBoundedLog(current: string, addition: string): string {
  const combined = current + addition;
  return combined.length <= MAX_PROCESS_LOG_BYTES
    ? combined
    : combined.slice(combined.length - MAX_PROCESS_LOG_BYTES);
}

export function snapshotSourceSocketPath(
  host: SnapshotSourceHost,
  udid: string,
  ownerId: string,
): string {
  const targetKey = createHash('sha256').update(udid).digest('hex').slice(0, 12);
  const ownerKey = createHash('sha256').update(ownerId).digest('hex').slice(0, 12);
  return path.join(
    SNAPSHOT_SOCKET_ROOT,
    `agent-device-ax-${targetKey}-${host.processId()}-${ownerKey}`,
    'snapshot.sock',
  );
}
