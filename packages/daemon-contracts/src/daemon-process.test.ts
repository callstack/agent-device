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

// #2376: ownership needs a live pid, an explicit non-zombie state, and a readable daemon command
// whose recorded lifetime the same validated observation confirmed. Darwin answers all three from
// one observation; every other platform keeps its command as the only proof.
test('stop verification requires one validated observation before any signal', () => {
  const pid = 4242;
  const startTime = 'macos:1760000000:123456';
  const daemonCommand = 'node /tmp/agent-device/dist/src/daemon.js';
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.spyOn(hostProcess, 'hostPlatform').mockReturnValue('darwin');
  const identity = vi
    .spyOn(hostProcess, 'readDarwinIdentity')
    .mockReturnValue({ outcome: 'observed', state: 'S', startTime, command: null });
  try {
    // The command never answered: refuse.
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    // A zombie refuses even a matching command on a matching birth.
    identity.mockReturnValue({
      outcome: 'observed',
      state: 'Z',
      startTime,
      command: daemonCommand,
    });
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    // A different birth refuses.
    identity.mockReturnValue({
      outcome: 'observed',
      state: 'S',
      startTime: 'macos:1:1',
      command: daemonCommand,
    });
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    // The daemon's own command on the matching birth verifies.
    identity.mockReturnValue({
      outcome: 'observed',
      state: 'S',
      startTime,
      command: daemonCommand,
    });
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), true);
    // A command that is not the daemon's refuses.
    identity.mockReturnValue({
      outcome: 'observed',
      state: 'S',
      startTime,
      command: 'vim src/daemon.ts',
    });
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    // An unanswered read discloses its failure and refuses.
    identity.mockReturnValue({
      outcome: 'unanswered',
      failure: {
        error: Object.assign(new Error('the identity read answered denied'), { code: 'EPERM' }),
        tool: 'darwin-process-identity',
      },
    });
    const observed: unknown[] = [];
    assert.equal(
      isAgentDeviceDaemonProcess(pid, startTime, (failure) => observed.push(failure)),
      false,
    );
    assert.equal(observed.length, 1);
    // Off Darwin the command stays the only proof: a zombie or an unreadable command refuses.
    vi.mocked(hostProcess.hostPlatform).mockReturnValue('linux');
    vi.spyOn(hostProcess, 'isProcessZombie').mockReturnValue(false);
    const command = vi.spyOn(hostProcess, 'readProcessCommand').mockReturnValue(null);
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    command.mockReturnValue('vim src/daemon.ts');
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    command.mockReturnValue(daemonCommand);
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), true);
    vi.mocked(hostProcess.isProcessZombie).mockReturnValue(true);
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    assert.deepEqual(
      kill.mock.calls.filter(([, signal]) => signal !== 0),
      [],
      'verification alone never signals',
    );
  } finally {
    vi.restoreAllMocks();
  }
});
