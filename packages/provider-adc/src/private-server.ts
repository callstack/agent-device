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
// Longer than the first connection's retries: the endpoint can refuse a new connection until it
// notices that the dropped one is gone.
const RESUME_MS = 30_000;
const PROBE_MS = 5_000;
const SILENT_PROBES = 5;

export function connectionClosed(message: string) {
  return new AppError('DEVICE_NOT_FOUND', message, {
    reason: LEASE_REASONS.connectionClosed.reason,
  });
}

export function isReconnecting(error: unknown) {
  return error instanceof AppError && error.details?.reason === TUNNEL_REASONS.reconnecting.reason;
}

/** The refusals of a new connection to a lease that is over. Any other refusal can pass. */
const LEASE_OVER: ReadonlySet<number | undefined> = new Set([401, 403, 404, 410]);

/**
 * Calls `end` when the connection is silent for too long, because a network drop without a close
 * frame raises no event. A pong can wait behind a large transfer, so received bytes and a send queue
 * that moves count too. Without a queue, sent bytes prove nothing: the OS buffers them.
 */
function watchLiveness(ws: WebSocket, socket: Socket, end: () => void) {
  let last = { received: 0, sent: 0, queued: false };
  let silent = 0;
  const timer = setInterval(() => {
    const queue = socket.writableLength;
    const now = {
      received: socket.bytesRead,
      sent: socket.bytesWritten - queue,
      queued: queue > 0,
    };
    const alive =
      now.received > last.received || (last.queued && now.sent > last.sent) || ws.isPaused;
    silent = alive ? 0 : silent + 1;
    last = now;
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
  let lost: string | undefined;
  let link: 'connecting' | 'ready' | 'reconnecting' | 'closed' = 'connecting';
  let drops = 0;
  let resume: ((budget: AbortSignal) => Promise<void>) | undefined;
  function fault() {
    link = 'closed';
    closed.abort(connectionClosed('ADC device connection ended.'));
  }
  /** Ends this server because the device connection failed. `failure` must not hold access data. */
  function lose(failure: string) {
    if (!closed.signal.aborted) lost = failure;
    fault();
  }
  /** Waits for the device on a new connection. The device server dials a lost device by itself. */
  async function reconnect(resume: (budget: AbortSignal) => Promise<void>) {
    link = 'reconnecting';
    const budget = AbortSignal.any([closed.signal, AbortSignal.timeout(RESUME_MS)]);
    try {
      // Until it dials, the server can still report the lost connection as ready.
      await once(relay, 'connection', { signal: budget });
      for (let seen = -1; seen !== drops;) {
        seen = drops;
        await resume(budget).catch((error: unknown) => {
          if (seen === drops || budget.aborted) throw error;
        });
      }
      budget.throwIfAborted();
      if (link === 'reconnecting') link = 'ready';
    } catch {
      lose('the device did not come back');
    }
  }
  function track(socket: Socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }
  const relay = createServer((socket) => {
    track(socket);
    let ws: WebSocket;
    try {
      ws = new WebSocket(access.url, {
        headers: { Authorization: 'Bearer ' + access.token },
        handshakeTimeout: 10_000,
      });
    } catch {
      socket.destroy();
      fault();
      return;
    }
    dialed.push(new Promise((resolve) => ws.once('close', () => resolve())));
    let dropped = false;
    function drop(failure: string, final = false) {
      if (dropped || socket.destroyed) return;
      dropped = true;
      drops += 1;
      if (link === 'reconnecting' && !final) {
        // The device server dials again as soon as its socket closes.
        setTimeout(() => socket.destroy(), RECONNECT_PAUSE_MS).unref();
        return;
      }
      if (link === 'ready' && resume && !final) void reconnect(resume);
      else lose(failure);
      socket.destroy();
    }
    ws.on('upgrade', (response) =>
      watchLiveness(ws, response.socket, () => {
        drop('no answer');
        ws.terminate();
      }),
    );
    // With this listener, ws leaves the refused request open until the socket's close ends it.
    ws.on('unexpected-response', (_request, { statusCode }) =>
      drop(`HTTP ${statusCode}`, LEASE_OVER.has(statusCode)),
    );
    ws.on('close', (code) => drop(`WebSocket close ${code}`));
    ws.on('error', (error: NodeJS.ErrnoException) => drop(error.code ?? 'WebSocket error'));
    const stream = createWebSocketStream(ws);
    stream.on('error', () => drop('WebSocket stream error'));
    socket.on('error', () => ws.terminate());
    socket.on('close', () => {
      if (link === 'connecting') lose('closed by the device server');
      ws.terminate();
    });
    socket.pipe(stream).pipe(socket);
  });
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
    link = 'closed';
    // Before fork there is no supervisor exit to signal the end of startup.
    if (!supervisor) fault();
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
   * `onReconnect`, a later drop does not end the server: it resolves when the device answers again.
   */
  async function start(
    protocol: 'ADB' | 'HDC',
    command: { executable: string; args: readonly string[]; env: NodeJS.ProcessEnv; port?: number },
    timeout: AbortSignal,
    connect: (budget: AbortSignal) => Promise<void>,
    onReconnect?: (budget: AbortSignal) => Promise<void>,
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
      link = 'ready';
      resume = onReconnect;
    } catch (error) {
      throw new AppError(
        'COMMAND_FAILED',
        `The leased ADC device did not become ready over ${protocol}.`,
        { reason: TUNNEL_REASONS.notReady.reason, ...(lost ? { connection: lost } : {}) },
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
      return lost !== undefined;
    },
    /** How many times the device connection dropped. */
    get drops() {
      return drops;
    },
    /** Refuses a command that has no device connection to run on. */
    requireOnline() {
      closed.signal.throwIfAborted();
      if (link !== 'reconnecting') return;
      throw new AppError('COMMAND_FAILED', 'The connection to the leased ADC device dropped.', {
        reason: TUNNEL_REASONS.reconnecting.reason,
        adbFailure: 'device_offline',
        adbHostRefusal: true,
        retriable: true,
        hint: 'agent-device is connecting to the same device again. Wait 5 seconds, take a new snapshot, then continue from what the screen shows.',
      });
    },
    fault,
    lose,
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
