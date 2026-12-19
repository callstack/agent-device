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

// #2376: ownership stands on the daemon command while the command is readable. A command read that
// never ran leaves the one proof judgeProcessIdentity holds for every recorded owner: an exact
// in-process lifetime. A table-sourced or absent lifetime proves nothing, and verification alone
// never signals.
test('stop verification proves ownership by command, then by exact in-process lifetime', () => {
  const pid = 4242;
  const startTime = 'macos:0f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f:1760000000:123456';
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const command = vi.spyOn(hostProcess, 'readProcessCommand').mockReturnValue(null);
  const observations = vi
    .spyOn(hostProcess, 'readHostProcessIdentityObservations')
    .mockReturnValue(new Map());
  try {
    // The command read never ran and the host named no lifetime: the stop refuses.
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);

    // An exact in-process lifetime answers for the unreadable command: the stop may signal.
    observations.mockReturnValue(new Map([[pid, { state: 'S', startTime }]]));
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), true);

    // A lifetime from the process table proves nothing here, however exact.
    observations.mockReturnValue(
      new Map([[pid, { state: 'S', startTime: 'posix:1760000000000' }]]),
    );
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);

    // A readable command that is not this daemon's refuses whatever the lifetime says.
    observations.mockReturnValue(new Map([[pid, { state: 'S', startTime }]]));
    command.mockReturnValue('vim src/daemon.ts');
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);

    // The daemon's own command verifies.
    command.mockReturnValue('node /tmp/agent-device/dist/src/daemon.js');
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), true);
    assert.deepEqual(
      kill.mock.calls.filter(([, signal]) => signal !== 0),
      [],
      'verification alone never signals',
    );
  } finally {
    vi.restoreAllMocks();
  }
});
