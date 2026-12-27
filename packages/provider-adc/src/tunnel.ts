import { execFile } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { adbEnvironment, adbExecutable } from './adb.ts';
import type { Attach } from './client.ts';
import { preparePrivateServer } from './private-server.ts';

const exec = promisify(execFile);

export function prepareAdb(access: Attach, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const adb = adbExecutable(env);
  const childEnv = adbEnvironment(env);
  const server = preparePrivateServer(access, signal);
  const { directory, relay, fault, track } = server;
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
  async function connect() {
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
    await server.start('ADB', command, async (budget) => {
      const run = (args: string[]) =>
        exec(adb, ['-L', socketSpec, ...args], { env: childEnv, signal: budget, timeout: 15_000 });
      await run(['connect', serial]);
      await run(['-s', serial, 'wait-for-device']);
      const result = await run(['-s', serial, 'get-state']);
      if (result.stdout.trim() !== 'device') fault();
    });
  }
  return { serial, socketSpec, closed: server.closed, connect, close: server.close };
}
