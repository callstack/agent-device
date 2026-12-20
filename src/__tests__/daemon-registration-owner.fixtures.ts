import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCmdDetachedMonitored } from '@agent-device/host-kit/command';
import { readProcessStartTime } from '@agent-device/host-kit/process';
import { stopDaemonProcess } from '@agent-device/daemon-contracts/daemon-process';
import type {
  DaemonPaths,
  ObservedDaemonIdentity,
} from '@agent-device/daemon-contracts/daemon-resolution';
import { launchDaemonProcess as launchOnHost } from '@agent-device/daemon-contracts/daemon-registration-owner';
import { sleep } from '@agent-device/host-kit/retry';

/** The registration fields every fixture in this family publishes. */
export const fields = {
  socketPort: 4210,
  token: 'token',
  version: '0.0.0-test',
  codeOrigin: 'checkout' as const,
  codeSignature: 'signature',
};

/**
 * Every record these fixtures publish describes a detached daemon: they write the file directly and
 * state no owner, which is exactly what a record predating the ownership field states.
 */
export function observedOf<T extends { pid: number; startTime: string | null }>(
  identity: T,
): ObservedDaemonIdentity {
  return { ...identity, ownership: 'detached' as const };
}

/** Rewrites the registration beside a launched pid, as a record without a start time would. */
export function replaceInfo(paths: DaemonPaths, pid: unknown, startTime?: string | null) {
  fs.writeFileSync(
    paths.infoPath,
    JSON.stringify({ pid, processStartTime: startTime, token: 'token', port: 4210 }),
  );
}

export async function waitForFixtureFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!fs.existsSync(filePath) && Date.now() < deadline) await sleep(20);
  assert.equal(fs.existsSync(filePath), true);
}

/** Stops every launched fixture daemon, then removes the state directory. */
export async function finishPrivateTestDaemons(
  paths: DaemonPaths,
  ...launches: (ReturnType<typeof launchDaemonProcess> | undefined)[]
): Promise<void> {
  for (const launch of launches) {
    if (!launch) continue;
    const termination = await stopDaemonProcess(
      { pid: launch.pid, startTime: launch.startTime ?? null },
      { mode: 'force', termTimeoutMs: 0, killTimeoutMs: 2_000 },
    );
    assert.notEqual(termination.status, 'retained', JSON.stringify(termination));
    await launch.exited;
  }
  fs.rmSync(paths.baseDir, { recursive: true, force: true });
}

// c237027737: server-lifecycle.ts readLockInfo/acquireDaemonLock/releaseDaemonLock.
const legacyLockProtocol = `
function readLockInfo(lockPath) {
  if (!fs.existsSync(lockPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    return parsed;
  } catch {
    return null;
  }
}
function acquireDaemonLock(baseDir, lockPath, lockData) {
  if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
  const payload = JSON.stringify(lockData, null, 2);
  const tryWriteLock = () => {
    try {
      fs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryWriteLock()) return true;
  const existing = readLockInfo(lockPath);
  if (existing?.pid && existing.pid !== process.pid &&
      isAgentDeviceDaemonProcess(existing.pid, existing.processStartTime)) return false;
  try { fs.unlinkSync(lockPath); } catch {}
  return tryWriteLock();
}
function releaseDaemonLock(lockPath) {
  const existing = readLockInfo(lockPath);
  if (existing && existing.pid !== process.pid) return;
  try { if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath); } catch {}
}
`;

export function spawnLegacyDaemonFixture(paths: DaemonPaths, acquisitionBarrier?: string) {
  const codeDir = path.join(paths.baseDir, 'legacy');
  const entry = path.join(codeDir, 'dist', 'src', 'internal', 'daemon.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(path.join(codeDir, 'package.json'), '{"type":"module"}');
  const processUrl = new URL(
    '../../packages/daemon-contracts/src/daemon-process.ts',
    import.meta.url,
  ).href;
  const hostProcessUrl = new URL('../../packages/host-kit/src/process.ts', import.meta.url).href;
  fs.writeFileSync(
    entry,
    `
import fs from 'node:fs';
import { isAgentDeviceDaemonProcess } from ${JSON.stringify(processUrl)};
import { readProcessStartTime } from ${JSON.stringify(hostProcessUrl)};
${legacyLockProtocol}
const paths = ${JSON.stringify(paths)};
const barrier = ${JSON.stringify(acquisitionBarrier)};
if (barrier) {
  fs.writeFileSync(barrier + '.ready-' + process.pid, 'ready');
  while (!fs.existsSync(barrier)) await new Promise(resolve => setTimeout(resolve, 10));
}
const identity = { pid: process.pid, processStartTime: readProcessStartTime(process.pid) };
const acquired = acquireDaemonLock(paths.baseDir, paths.lockPath, {
  ...identity, version: '0.21.20', startedAt: Date.now(),
});
fs.writeFileSync(paths.baseDir + '/legacy-disposition.json', JSON.stringify({ acquired }));
if (!acquired) process.exit(0);
const registration = JSON.stringify({ ...identity, port: 4210, token: 'legacy-token', version: '0.21.20' });
// Published through a temp file like the real owner does: callers wait on
// fs.existsSync(paths.infoPath) as the signal that registration completed, and a direct
// writeFileSync creates the file before its bytes exist, so that wait can return an
// empty registration. Renaming last also means the lock file is fully written by then.
const registrationTemp = paths.infoPath + '.' + process.pid + '.tmp';
fs.writeFileSync(registrationTemp, registration);
fs.renameSync(registrationTemp, paths.infoPath);
process.on('SIGTERM', () => { releaseDaemonLock(paths.lockPath); process.exit(0); });
setInterval(() => {}, 1000);
`,
  );
  const child = runCmdDetachedMonitored(process.execPath, ['--experimental-strip-types', entry]);
  const startTime = readProcessStartTime(child.pid);
  return {
    pid: child.pid,
    exited: child.exited,
    async stop() {
      const result = await stopDaemonProcess(
        { pid: child.pid, startTime },
        { mode: 'force', termTimeoutMs: 0, killTimeoutMs: 2_000 },
      );
      assert.notEqual(result.status, 'retained', JSON.stringify(result));
      await child.exited;
    },
  };
}

/** Launches a daemon from the live process host, the one these tests run as. */
export function launchDaemonProcess(
  input: Omit<Parameters<typeof launchOnHost>[0], 'env' | 'cwd'>,
): ReturnType<typeof launchOnHost> {
  return launchOnHost({ ...input, env: process.env, cwd: process.cwd() });
}
