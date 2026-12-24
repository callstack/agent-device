import { execFile, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket, { createWebSocketStream } from 'ws';
import { AppError } from '@agent-device/kernel/errors';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import { adbEnvironment, adbExecutable } from './adb.ts';
import type { Attach } from './client.ts';

const exec = promisify(execFile);

export function prepareAdb(access: Attach, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  if (process.platform === 'win32')
    throw new AppError('UNSUPPORTED_OPERATION', 'ADC requires Unix domain sockets.');
  signal.throwIfAborted();
  const adb = adbExecutable(env);
  const childEnv = adbEnvironment(env);
  const directory = mkdtempSync('/tmp/agent-device-adc-');
  const devicePath = path.join(directory, 'device');
  const serverPath = path.join(directory, 'server');
  const clientPath = path.join(directory, 'client');
  const socketSpec = 'localfilesystem:' + clientPath;
  const serial = 'localfilesystem:' + devicePath;
  const sockets = new Set<Socket>();
  const closed = new AbortController();
  const fault = () =>
    closed.abort(
      new AppError('DEVICE_NOT_FOUND', 'ADC device connection ended.', {
        reason: LEASE_REASONS.connectionClosed.reason,
      }),
    );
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
  // adb auto-starts a server on ECONNREFUSED. Its clients always reach this listener, even if
  // the foreground server dies. Retire the entire directory before closing the listener.
  const control = createServer((socket) => {
    track(socket);
    const upstream = createConnection(serverPath);
    track(upstream);
    upstream.on('error', () => {
      socket.destroy();
      fault();
    });
    socket.on('error', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    socket.pipe(upstream).pipe(socket);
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
      const listeners = [control, relay]
        .filter((server) => server.listening)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve())));
      for (const socket of sockets) socket.destroy();
      if (supervisor?.child.connected) supervisor.child.disconnect();
      await Promise.all([...listeners, supervisor?.stopped]);
    } finally {
      await rm(directory + '-closed', { recursive: true, force: true });
    }
  }
  const startup = AbortSignal.any([signal, closed.signal]);
  async function listen(server: Server, address: string) {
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
  }
  async function connect() {
    // Registration calls connect synchronously after prepareAdb checks the signal.
    // Once we yield, teardown can retire the directory before either listener resumes.
    await listen(relay, devicePath);
    startup.throwIfAborted();
    await listen(control, clientPath);
    startup.throwIfAborted();
    const helper = new URL('./adb-server.mjs', import.meta.url);
    const child = fork(helper, [adb, directory], {
      env: childEnv,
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
            // An unexpectedly killed supervisor cannot reap its foreground adb. Both belong to this group.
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
      const run = (args: string[]) =>
        exec(adb, ['-L', socketSpec, ...args], { env: childEnv, signal: budget, timeout: 15_000 });
      await run(['connect', serial]);
      await run(['-s', serial, 'wait-for-device']);
      const result = await run(['-s', serial, 'get-state']);
      if (result.stdout.trim() !== 'device') fault();
      budget.throwIfAborted();
    } catch (error) {
      throw new AppError(
        'COMMAND_FAILED',
        'The leased ADC device did not become ready over ADB.',
        undefined,
        error,
      );
    }
  }
  return { serial, socketSpec, closed: closed.signal, connect, close };
}
