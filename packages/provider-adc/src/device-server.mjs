// The IPC channel closes even if the agent-device daemon is killed. Keep the foreground device
// server here so it can always be reaped before its directory is removed.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Without a loopback port, the server listens on the socket named "server" in its directory.
const [executable, directory, port, ...args] = process.argv.slice(2);
if (!process.send || !executable || !directory)
  throw new Error('Expected an ADC supervisor IPC channel.');

const socket = path.join(directory, 'server');
const child = spawn(executable, args, { stdio: 'ignore' });
const exited = once(child, 'close');
let closed = false;
function stop() {
  if (closed) return;
  closed = true;
  try {
    renameSync(directory, directory + '-closed');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}
process.once('disconnect', stop);
if (!process.connected) stop();
async function listening() {
  // The socket file exists before the server listens on it, so only a connection proves readiness.
  const probe = createConnection(port ? { host: '127.0.0.1', port } : { path: socket });
  try {
    await once(probe, 'connect');
    return true;
  } catch {
    return false;
  } finally {
    probe.destroy();
  }
}
async function notifyReady() {
  while (!closed && process.connected) {
    if (await listening()) {
      process.send?.('ready', (error) => {
        if (error) stop();
      });
      return;
    }
    await delay(20);
  }
}
try {
  void notifyReady().catch(stop);
  await exited;
} finally {
  stop();
  await rm(directory + '-closed', { recursive: true, force: true });
  if (process.connected) process.disconnect();
}
