import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import {
  createConnection,
  createServer,
  type ListenOptions,
  type Server,
  type Socket,
} from 'node:net';
import path from 'node:path';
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
} as const satisfies ReasonTable<'leases'>;

const STARTUP_MS = 45_000;
const RECONNECT_MS = 10_000;
const RECONNECT_PAUSE_MS = 500;

export function connectionClosed(message: string) {
  return new AppError('DEVICE_NOT_FOUND', message, {
    reason: LEASE_REASONS.connectionClosed.reason,
  });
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
  const fault = () => closed.abort(connectionClosed('ADC device connection ended.'));
  const dialed: Promise<void>[] = [];
  let lost: string | undefined;
  let ready = false;
  let droppedLocally = false;
  /** Ends this server because the device connection failed. `failure` must not hold access data. */
  function lose(failure: string) {
    if (!closed.signal.aborted) lost = failure;
    fault();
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
    function drop(failure: string) {
      if (!socket.destroyed) lose(failure);
      socket.destroy();
    }
    // With this listener, ws leaves the refused request open until the socket's close ends it.
    ws.on('unexpected-response', (_request, response) => drop(`HTTP ${response.statusCode}`));
    ws.on('close', (code) => drop(`WebSocket close ${code}`));
    ws.on('error', (error: NodeJS.ErrnoException) => drop(error.code ?? 'WebSocket error'));
    const stream = createWebSocketStream(ws);
    stream.on('error', () => drop('WebSocket stream error'));
    socket.on('error', () => ws.terminate());
    socket.on('close', () => {
      if (!ready && !closing && !startup.aborted) {
        droppedLocally = true;
        fault();
      }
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
  /** Runs the server under its supervisor, then `connect` within the same startup budget. */
  async function start(
    protocol: 'ADB' | 'HDC',
    command: { executable: string; args: readonly string[]; env: NodeJS.ProcessEnv; port?: number },
    timeout: AbortSignal,
    connect: (budget: AbortSignal) => Promise<void>,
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
      ready = true;
    } catch (error) {
      // A server that exits also drops its connection, but then it accepts no other one.
      if (droppedLocally && (await accepts(command.port ?? path.join(directory, 'server'))))
        lost = 'closed by the device server';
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
    fault,
    lose,
    track,
    listen,
    start,
    close,
  };
}

type PrivateServer = ReturnType<typeof preparePrivateServer>;

async function accepts(address: number | string) {
  const probe =
    typeof address === 'number'
      ? createConnection(address, '127.0.0.1')
      : createConnection(address);
  try {
    await once(probe, 'connect');
    return true;
  } catch {
    return false;
  } finally {
    probe.destroy();
  }
}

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
  function mayRetry(unconnected: number, reconnectUntil: number, timeout: AbortSignal) {
    if (closing || signal.aborted || timeout.aborted) return false;
    if (current.server.lost) return Date.now() < reconnectUntil;
    return retryUnconnected(current, unconnected);
  }
  async function connect() {
    const timeout = AbortSignal.timeout(STARTUP_MS);
    const reconnectUntil = Date.now() + RECONNECT_MS;
    let unconnected = 0;
    const inTime = () => mayRetry(unconnected, reconnectUntil, timeout);
    for (;;) {
      try {
        return await open(current, timeout);
      } catch (error) {
        if (!current.server.lost) unconnected += 1;
        // The cleanup and the pause can use up the remaining time.
        if (!inTime() || !(await retire(current.server, signal)) || !inTime()) throw error;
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
