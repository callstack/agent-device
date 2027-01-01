import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type ListenOptions, type Server, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { createWebSocketStream } from 'ws';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import type { Attach } from './client.ts';

const TUNNEL_REASONS = {
  // The first connection to a leased ADC device did not succeed: the short time for retries ran out,
  // the device server could not run, or the start was canceled. `details.connection` names the last
  // connection failure, if there was one.
  notReady: { reason: 'adc-tunnel-not-ready' },
  // The connection to a leased ADC device dropped and agent-device is connecting to the same device
  // again. Wait a few seconds, take a new snapshot, then continue from what the screen shows.
  reconnecting: { reason: 'adc-tunnel-reconnecting' },
} as const satisfies ReasonTable<'leases'>;

const STARTUP_MS = 45_000;
const RECONNECT_MS = 10_000;
const RECONNECT_PAUSE_MS = 500;
const RESUME_MS = 30_000;
const PROBE_MS = 5_000;
const SILENT_PROBES = 5;
// A read from a local socket returns at most 64 KiB, so less than 128 KiB separates two pings.
const PING_BYTES = 64 * 1024;

type Resume = (signal: AbortSignal) => Promise<void>;
/** The connection to the device. `dial` is its newest attempt, and aborting it ends that attempt. */
type Link =
  | { kind: 'connecting'; dial?: AbortController }
  | { kind: 'ready'; dial?: AbortController; resume?: Resume }
  | { kind: 'reconnecting'; dial?: AbortController; resume: Resume }
  | { kind: 'closed'; failure?: string };

export function connectionClosed(message: string) {
  return new AppError('DEVICE_NOT_FOUND', message, {
    reason: LEASE_REASONS.connectionClosed.reason,
  });
}

export function isReconnecting(error: unknown) {
  return error instanceof AppError && error.details?.reason === TUNNEL_REASONS.reconnecting.reason;
}

/**
 * Calls `end` when the connection is silent for too long, because a network drop without a close
 * frame raises no event. The OS can take megabytes of a slow upload at once, so sent bytes prove
 * nothing and a timed ping waits behind them. Pings between the data return pongs as it arrives.
 */
function watchLiveness(ws: WebSocket, remote: Socket, local: Socket, end: () => void) {
  let silent = 0;
  let progress = 0;
  let unmarked = 0;
  local.on('data', (bytes) => {
    unmarked += bytes.length;
    if (unmarked < PING_BYTES) return;
    unmarked = 0;
    ws.ping();
  });
  const timer = setInterval(() => {
    // While the device server is slow to take received bytes, the connection itself is not read.
    const now = remote.bytesRead + local.bytesWritten - local.writableLength;
    silent = now > progress ? 0 : silent + 1;
    progress = now;
    if (silent >= SILENT_PROBES) end();
    else ws.ping();
  }, PROBE_MS);
  timer.unref();
  ws.once('close', () => clearInterval(timer));
}

/** One private device server: its directory, its supervisor and the relay to the leased device. */
export function preparePrivateServer(access: Attach, signal: AbortSignal) {
  if (process.platform === 'win32')
    throw new AppError('UNSUPPORTED_OPERATION', 'ADC requires Unix domain sockets.');
  signal.throwIfAborted();
  const directory = mkdtempSync('/tmp/agent-device-adc-');
  const sockets = new Set<Socket>();
  const listeners = new Set<Server>();
  const closed = new AbortController();
  const dialed: Promise<void>[] = [];
  let link: Link = { kind: 'connecting' };
  /** Ends this server for good. `failure` names a failed device connection, without access data. */
  function end(failure?: string) {
    if (link.kind === 'closed') return;
    const { dial } = link;
    link = { kind: 'closed', failure };
    dial?.abort();
    closed.abort(connectionClosed('ADC device connection ended.'));
  }
  const fault = () => end();
  /** Ends one attempt. After the first connection, the device server then dials again by itself. */
  function drop(dial: AbortController, failure: string) {
    if (link.kind === 'closed' || link.dial !== dial) return;
    if (link.kind === 'connecting' || !link.resume) return end(failure);
    if (link.kind === 'ready') {
      const lost: Link = { kind: 'reconnecting', resume: link.resume };
      link = lost;
      AbortSignal.timeout(RESUME_MS).addEventListener('abort', () => {
        if (link === lost) end('the device did not come back');
      });
    }
    link.dial = undefined;
    dial.abort();
  }
  async function restore(dial: AbortController, resume: Resume) {
    try {
      await resume(dial.signal);
    } catch {
      return drop(dial, 'device not ready');
    }
    if (link.kind === 'reconnecting' && link.dial === dial) link = { kind: 'ready', dial, resume };
  }
  function track(socket: Socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }
  async function connectDevice(socket: Socket) {
    track(socket);
    // A new socket means that the device server gave up the previous one.
    if (link.kind !== 'closed' && link.dial) drop(link.dial, 'replaced by the device server');
    if (link.kind === 'closed') return socket.destroy();
    const dial = new AbortController();
    const { signal } = dial;
    link.dial = dial;
    signal.addEventListener('abort', () => socket.destroy());
    socket.on('error', () => drop(dial, 'device server error'));
    socket.on('close', () => drop(dial, 'closed by the device server'));
    if (link.kind === 'reconnecting')
      await delay(RECONNECT_PAUSE_MS, undefined, { signal, ref: false }).catch(() => {});
    if (signal.aborted) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(access.url, {
        headers: { Authorization: 'Bearer ' + access.token },
        handshakeTimeout: 10_000,
      });
    } catch {
      return fault();
    }
    dialed.push(new Promise((resolve) => ws.once('close', () => resolve())));
    signal.addEventListener('abort', () => ws.terminate());
    // With this listener, ws leaves the refused request open until `drop` ends it.
    ws.on('unexpected-response', (_request, { statusCode }) => {
      // Only a rejected token is final. A live lease can refuse while its old connection is open.
      if (statusCode === 401) end('HTTP 401');
      else drop(dial, `HTTP ${statusCode}`);
    });
    ws.on('upgrade', ({ socket: remote }) =>
      watchLiveness(ws, remote, socket, () => drop(dial, 'no answer')),
    );
    ws.on('open', () => {
      if (link.kind === 'reconnecting' && link.dial === dial) void restore(dial, link.resume);
    });
    ws.on('close', (code) => drop(dial, `WebSocket close ${code}`));
    ws.on('error', (error: NodeJS.ErrnoException) => drop(dial, error.code ?? 'WebSocket error'));
    const stream = createWebSocketStream(ws);
    stream.on('error', () => drop(dial, 'WebSocket stream error'));
    socket.pipe(stream).pipe(socket);
  }
  const relay = createServer((socket) => void connectDevice(socket));
  let supervisor: { child: ChildProcess; stopped: Promise<void> } | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= teardown().catch((error) => {
      closing = undefined;
      throw error;
    });
    return closing;
  }
  let retired = false;
  async function teardown() {
    end();
    if (!retired) {
      // The supervisor can already have retired the paths after losing its parent.
      try {
        renameSync(directory, directory + '-closed');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      retired = true;
    }
    try {
      const stopping = [...listeners]
        .filter((server) => server.listening)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve())));
      for (const socket of sockets) socket.destroy();
      if (supervisor?.child.connected) supervisor.child.disconnect();
      await Promise.all([...stopping, ...dialed, supervisor?.stopped]);
    } finally {
      await rm(directory + '-closed', { recursive: true, force: true });
    }
  }
  const startup = AbortSignal.any([signal, closed.signal]);
  async function listen(server: Server, address: ListenOptions) {
    listeners.add(server);
    // Close can suppress 'listening'. Caller cancellation must not detach the
    // error handler before a failed bind emits its error on the next tick.
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.once('error', reject).once('close', resolve).once('listening', resolve);
    try {
      server.listen(address);
      await promise;
    } finally {
      server.off('error', reject).off('close', resolve).off('listening', resolve);
    }
    // Teardown can retire the directory while this listener starts.
    startup.throwIfAborted();
  }
  /**
   * Runs the server under its supervisor, then `connect` within the same startup budget. With
   * `onReconnect`, a later drop does not end the server: it waits for the device on the new dial.
   */
  async function start(
    protocol: 'ADB' | 'HDC',
    command: { executable: string; args: readonly string[]; env: NodeJS.ProcessEnv; port?: number },
    timeout: AbortSignal,
    connect: (budget: AbortSignal) => Promise<void>,
    onReconnect?: Resume,
  ) {
    const helper = new URL('./device-server.mjs', import.meta.url);
    const argv = [command.executable, directory, String(command.port ?? ''), ...command.args];
    const child = fork(helper, argv, {
      env: command.env,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
    });
    const group = child.pid;
    // Failed spawns emit error without exit. There is no process to reap.
    const stopped =
      group === undefined
        ? once(child, 'error').then(fault)
        : once(child, 'exit').then(([, termination]) => {
            // An unexpectedly killed supervisor cannot reap its server. Both belong to this group.
            if (termination) {
              try {
                process.kill(-group, 'SIGKILL');
              } catch (error) {
                // macOS can report EPERM for a group whose processes have already exited.
                const { code } = error as NodeJS.ErrnoException;
                if (code !== 'ESRCH' && !(process.platform === 'darwin' && code === 'EPERM'))
                  throw error;
              }
            }
            fault();
          });
    // Wake a pending connect on reaping failure, but keep the rejection for close().
    void stopped.catch(fault);
    supervisor = { child, stopped };
    const budget = AbortSignal.any([startup, timeout]);
    try {
      await once(child, 'message', { signal: budget });
      await connect(budget);
      budget.throwIfAborted();
      if (link.kind === 'connecting')
        link = { kind: 'ready', dial: link.dial, resume: onReconnect };
    } catch (error) {
      const failure = link.kind === 'closed' ? link.failure : undefined;
      throw new AppError(
        'COMMAND_FAILED',
        `The leased ADC device did not become ready over ${protocol}.`,
        { reason: TUNNEL_REASONS.notReady.reason, ...(failure ? { connection: failure } : {}) },
        error,
      );
    }
  }
  return {
    directory,
    relay,
    closed: closed.signal,
    /** Whether the device connection failed, rather than the server or its caller. */
    get lost() {
      return link.kind === 'closed' && link.failure !== undefined;
    },
    /** A different object after the device connection dropped. */
    get link(): object {
      return link;
    },
    /** Refuses a command that has no device connection to run on. */
    requireOnline() {
      closed.signal.throwIfAborted();
      if (link.kind !== 'reconnecting') return;
      throw new AppError('COMMAND_FAILED', 'The connection to the leased ADC device dropped.', {
        reason: TUNNEL_REASONS.reconnecting.reason,
        adbFailure: 'device_offline',
        adbHostRefusal: true,
        retriable: true,
        hint: 'agent-device is connecting to the same device again. Wait 5 seconds, take a new snapshot, then continue from what the screen shows.',
      });
    },
    fault,
    lose: end,
    track,
    listen,
    start,
    close,
  };
}

type PrivateServer = ReturnType<typeof preparePrivateServer>;

/**
 * Opens a lease's first connection. The handshake status does not tell a temporary refusal from a
 * final one, so a failed connection is tried again for a short time, after it closed completely.
 */
export function prepareConnection<T extends { server: PrivateServer }>(
  signal: AbortSignal,
  prepare: () => T,
  open: (attempt: T, timeout: AbortSignal) => Promise<void>,
  retryUnconnected: (attempt: T, failures: number) => boolean = () => false,
) {
  let current = prepare();
  let closing = false;
  let unconnected = 0;
  let reconnectUntil: number | undefined;
  function mayRetry(timeout: AbortSignal) {
    if (closing || signal.aborted || timeout.aborted) return false;
    if (reconnectUntil !== undefined && Date.now() >= reconnectUntil) return false;
    return current.server.lost || retryUnconnected(current, unconnected);
  }
  async function connect() {
    const timeout = AbortSignal.timeout(STARTUP_MS);
    for (;;) {
      try {
        return await open(current, timeout);
      } catch (error) {
        if (current.server.lost) reconnectUntil ??= Date.now() + RECONNECT_MS;
        else unconnected += 1;
        const retired = mayRetry(timeout) && (await retire(current.server, signal));
        // The cleanup and the pause can use up the remaining time.
        if (!retired || !mayRetry(timeout)) throw error;
        current = prepare();
      }
    }
  }
  return {
    get current() {
      return current;
    },
    connect,
    close() {
      closing = true;
      return current.server.close();
    },
  };
}

/** Whether the failed server closed completely. If not, it stays current and its owner closes it. */
async function retire(server: PrivateServer, signal: AbortSignal) {
  try {
    await server.close();
  } catch {
    return false;
  }
  if (server.lost) await delay(RECONNECT_PAUSE_MS, undefined, { signal }).catch(() => {});
  return true;
}
