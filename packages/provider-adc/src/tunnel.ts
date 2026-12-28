import { execFile } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { adbEnvironment, adbExecutable } from './adb.ts';
import type { Attach } from './client.ts';
import { prepareConnection, preparePrivateServer } from './private-server.ts';

const exec = promisify(execFile);

export function prepareAdb(access: Attach, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const connection = prepareConnection(
    signal,
    () => prepareAttempt(access, env, signal),
    (attempt, timeout) => attempt.open(timeout),
  );
  return {
    get serial() {
      return connection.current.serial;
    },
    get socketSpec() {
      return connection.current.socketSpec;
    },
    get closed() {
      return connection.current.server.closed;
    },
    connect: connection.connect,
    close: connection.close,
  };
}

function prepareAttempt(access: Attach, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const adb = adbExecutable(env);
  const childEnv = adbEnvironment(env);
  const server = preparePrivateServer(access, signal);
  const { directory, relay, fault, lose, track } = server;
  const devicePath = path.join(directory, 'device');
  const serverPath = path.join(directory, 'server');
  const clientPath = path.join(directory, 'client');
  const socketSpec = 'localfilesystem:' + clientPath;
  const serial = 'localfilesystem:' + devicePath;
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
  async function open(timeout: AbortSignal) {
    // Registration calls connect synchronously after prepareAdb checks the signal.
    await server.listen(relay, { path: devicePath });
    await server.listen(control, { path: clientPath });
    const command = {
      executable: adb,
      args: [
        '-L',
        'localfilesystem:' + serverPath,
        '--one-device',
        'adc-no-usb',
        'server',
        'nodaemon',
      ],
      // ADB pipelines writes only when the device also advertises delayed_ack.
      env: { ...childEnv, ADB_BURST_MODE: '1' },
    };
    await server.start('ADB', command, timeout, async (budget) => {
      const run = (args: string[]) =>
        exec(adb, ['-L', socketSpec, ...args], { env: childEnv, signal: budget, timeout: 15_000 });
      await run(['connect', serial]);
      try {
        await run(['-s', serial, 'wait-for-device']);
        const { stdout } = await run(['-s', serial, 'get-state']);
        if (stdout.trim() !== 'device') lose('device not ready');
      } catch (error) {
        if (!budget.aborted) lose('device not ready');
        throw error;
      }
    });
  }
  return { server, serial, socketSpec, open };
}
