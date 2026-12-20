import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import * as hostProcess from '@agent-device/host-kit/process';
import type { DarwinIdentity } from '@agent-device/host-kit/process';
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

test('stop verification requires one validated observation before any signal', async () => {
  const pid = 4242;
  const startTime = 'macos:1760000000:123456';
  const daemonCommand = 'node /tmp/agent-device/dist/src/daemon.js';
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.spyOn(hostProcess, 'hostPlatform').mockReturnValue('darwin');
  const identity = vi
    .spyOn(hostProcess, 'readDarwinIdentity')
    .mockReturnValue({ outcome: 'observed', state: 'S', startTime, command: null });
  try {
    const observation = (
      state: string,
      command: string | null,
      birth: string = startTime,
    ): DarwinIdentity => ({ outcome: 'observed', state, startTime: birth, command });
    const answers: ReadonlyArray<[string, DarwinIdentity, boolean]> = [
      ['no command answered', observation('S', null), false],
      ['a zombie refuses any command', observation('Z', daemonCommand), false],
      ['a different birth refuses', observation('S', daemonCommand, 'macos:1:1'), false],
      ["the daemon's own command verifies", observation('S', daemonCommand), true],
      ['a foreign command refuses', observation('S', 'vim src/daemon.ts'), false],
    ];
    for (const [label, answer, verdict] of answers) {
      identity.mockReturnValue(answer);
      assert.equal(isAgentDeviceDaemonProcess(pid, startTime), verdict, label);
    }
    identity.mockReturnValue({
      outcome: 'unanswered',
      failure: {
        error: Object.assign(new Error('the identity read answered denied'), { code: 'EPERM' }),
        tool: '/bin/ps',
      },
    });
    const seen: unknown[] = [];
    assert.equal(
      isAgentDeviceDaemonProcess(pid, startTime, (f) => seen.push(f)),
      false,
    );
    assert.equal(seen.length, 1);
    // The stop itself gates on the same observation: an unanswered identity is never signalled,
    // and the refusal it reports carries the read's own cause.
    vi.spyOn(hostProcess, 'readHostProcessIdentityObservations').mockReturnValue(
      new Map([[pid, { state: 'S', startTime }]]),
    );
    const stopped = await stopDaemonProcess(
      { pid, startTime },
      { mode: 'graceful', termTimeoutMs: 0, killTimeoutMs: 0 },
    );
    assert.equal(stopped.status, 'retained');
    if (stopped.status === 'retained') {
      assert.equal(stopped.reason, 'identity-unverified');
      assert.deepEqual(stopped.identityUnavailable, {
        reason: 'process-identity-read-denied',
        tool: '/bin/ps',
        errno: 'EPERM',
      });
    }
    assert.deepEqual(
      kill.mock.calls.filter(([, signal]) => signal !== 0),
      [],
      'an unanswered identity is never signalled',
    );
    vi.mocked(hostProcess.hostPlatform).mockReturnValue('linux');
    const command = vi.spyOn(hostProcess, 'readProcessCommand').mockReturnValue(null);
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    command.mockReturnValue('vim src/daemon.ts');
    assert.equal(isAgentDeviceDaemonProcess(pid, startTime), false);
    command.mockReturnValue(daemonCommand);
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
