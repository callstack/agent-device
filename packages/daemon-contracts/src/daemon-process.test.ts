import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import * as hostProcess from '@agent-device/host-kit/process';
import {
  isAgentDeviceDaemonCommand,
  isAgentDeviceDaemonProcess,
  stopDaemonProcess,
} from './daemon-process.ts';

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync,
}));

test('isAgentDeviceDaemonCommand matches expected daemon command', () => {
  assert.equal(isAgentDeviceDaemonCommand('node /tmp/agent-device/dist/src/daemon.js'), true);
  assert.equal(
    isAgentDeviceDaemonCommand('node /tmp/agent-device/dist/src/internal/daemon.js'),
    true,
  );
  assert.equal(
    isAgentDeviceDaemonCommand(
      'node --experimental-strip-types /worktrees/agent-device/src/daemon.ts',
    ),
    true,
  );
  assert.equal(isAgentDeviceDaemonCommand('node -e "setInterval(() => {}, 1000)"'), false);
});

test('isAgentDeviceDaemonCommand matches daemons from branch-named checkouts', () => {
  assert.equal(
    isAgentDeviceDaemonCommand(
      '/usr/bin/node /Users/dev/worktrees/repair-evidence/dist/src/internal/daemon.js',
    ),
    true,
  );
  assert.equal(
    isAgentDeviceDaemonCommand('/usr/bin/node /Users/dev/wt/fix-1545/dist/src/daemon.js'),
    true,
  );
  assert.equal(
    isAgentDeviceDaemonCommand(
      '/usr/bin/node --experimental-strip-types /Users/dev/wt/fix-1545/src/daemon.ts',
    ),
    true,
  );
  assert.equal(
    isAgentDeviceDaemonCommand(
      String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\dev\wt\fix-1545\dist\src\daemon.js"`,
    ),
    true,
  );
});

test('isAgentDeviceDaemonCommand rejects commands that only resemble a daemon entry', () => {
  assert.equal(
    isAgentDeviceDaemonCommand('/usr/bin/node /Users/dev/wt/fix-1545/dist/src/daemon-worker.js'),
    false,
  );
  assert.equal(
    isAgentDeviceDaemonCommand('/usr/bin/node /Users/dev/wt/fix-1545/dist/src/internal/server.js'),
    false,
  );
  assert.equal(
    isAgentDeviceDaemonCommand('/usr/bin/node /Users/dev/wt/fix-1545/dist/src/bin.js'),
    false,
  );
  assert.equal(isAgentDeviceDaemonCommand('vim src/daemon.ts'), false);
});

test('Windows stop must verify both identity fields in one CIM row', async () => {
  const pid = 4242;
  const startTime = '202610081234567890129';
  const daemon = String.raw`node C:\app\dist\src\internal\daemon.js`;
  const row = (birth: string, command: string) => ({
    stdout: `${pid}|4321|${birth}|${command}\r\n`,
    stderr: '',
    status: 0,
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    // The first exit probe sees the original process. At verification its command
    // is unreadable. The next query sees a new daemon that inherited the PID.
    spawnSync
      .mockReturnValueOnce(row(startTime, daemon))
      .mockReturnValueOnce(row(startTime, ''))
      .mockReturnValue(row('202611081234567890129', daemon));
    const result = await stopDaemonProcess(
      { pid, startTime },
      { mode: 'force', termTimeoutMs: 0, killTimeoutMs: 0 },
    );
    assert.deepEqual(
      kill.mock.calls.filter(([, signal]) => signal !== 0),
      [],
    );
    assert.deepEqual(result, {
      status: 'exited',
      mode: 'already-exited',
      identity: { pid, startTime },
    });
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);

    spawnSync.mockReset().mockReturnValue(row(startTime, daemon));
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), true);
    assert.equal(spawnSync.mock.calls.length, 1);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    kill.mockRestore();
    spawnSync.mockReset();
  }
});

// #2376: where the command read never ran (a sandbox refusing the process-table tool), macOS
// verification falls back to the confirmed recorded lifetime; every other platform keeps the
// command as the only proof.
test('stop verification accepts a confirmed lifetime only when the command read never ran', () => {
  const pid = 4242;
  const startTime = 'posix:1760000000000';
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const command = vi.spyOn(hostProcess, 'readProcessCommand').mockReturnValue(null);
  const start = vi.spyOn(hostProcess, 'readProcessStartTime').mockReturnValue(startTime);
  vi.spyOn(hostProcess, 'hostPlatform').mockReturnValue('darwin');
  try {
    // The command read ran and could not name the process; the live start token still equals the
    // recorded one, so the lifetime is confirmed and the stop may signal.
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), true);
    assert.equal(command.mock.calls.length, 1);
    assert.deepEqual(
      kill.mock.calls.filter(([, signal]) => signal !== 0),
      [],
      'verification alone never signals',
    );

    // A start token that is not the recorded one proves nothing: the stop stays refused.
    start.mockReturnValue('posix:1760000001000');
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);

    // A readable command that is not this daemon's refuses, confirmed lifetime or not.
    start.mockReturnValue(startTime);
    command.mockReturnValue('vim src/daemon.ts');
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);

    // Off macOS the command stays the only proof: a command read that never ran refuses.
    vi.mocked(hostProcess.hostPlatform).mockReturnValue('linux');
    command.mockReturnValue(null);
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
  } finally {
    vi.restoreAllMocks();
  }
});
