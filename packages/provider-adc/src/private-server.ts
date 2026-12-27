import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type ListenOptions, type Server, type Socket } from 'node:net';
import WebSocket, { createWebSocketStream } from 'ws';
import { AppError } from '@agent-device/kernel/errors';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import type { Attach } from './client.ts';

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
    const stream = createWebSocketStream(ws);
    stream.on('error', () => {
      if (!socket.destroyed) fault();
      socket.destroy();
    });
    ws.on('close', () => {
      if (!socket.destroyed) fault();
      socket.destroy();
    });
    socket.on('error', () => ws.terminate());
    socket.on('close', () => ws.terminate());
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
      await Promise.all([...stopping, supervisor?.stopped]);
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
  /** Runs the server under its supervisor, then `connect` with the rest of the startup budget. */
  async function start(
    protocol: 'ADB' | 'HDC',
    command: { executable: string; args: readonly string[]; env: NodeJS.ProcessEnv; port?: number },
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
    const budget = AbortSignal.any([startup, AbortSignal.timeout(45_000)]);
    try {
      await once(child, 'message', { signal: budget });
      await connect(budget);
      budget.throwIfAborted();
    } catch (error) {
      throw new AppError(
        'COMMAND_FAILED',
        `The leased ADC device did not become ready over ${protocol}.`,
        undefined,
        error,
      );
    }
  }
  return { directory, relay, closed: closed.signal, fault, track, listen, start, close };
}
