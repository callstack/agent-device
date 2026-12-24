import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, test, vi } from 'vitest';

const { refusedTools, syncTools } = vi.hoisted(() => ({
  refusedTools: new Map<string, string>(),
  syncTools: [] as string[],
}));

vi.mock('./exec.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exec.ts')>();
  const { AppError: ExecError } = await import('@agent-device/kernel/errors');
  return {
    ...actual,
    runCmdSync: (...[cmd, args, options]: Parameters<typeof actual.runCmdSync>) => {
      syncTools.push(cmd);
      const code = refusedTools.get(cmd);
      if (code === undefined) return actual.runCmdSync(cmd, args, options);
      const cause = Object.assign(new Error(code), { code, syscall: `spawnSync ${cmd}` });
      throw new ExecError('COMMAND_FAILED', `Failed to run ${cmd}`, { cmd }, cause);
    },
  };
});

import { runCmd, withCommandHost } from './exec.ts';
import {
  listHostProcesses,
  readHostProcessIdentityObservations,
  readProcessCommand,
  readProcessStartTime,
  runHostPs,
} from './host-process.ts';
import type { HostProcessRunCommand } from './host-process-types.ts';
import { assertProcessTableNotRefused } from './owner-identity.ts';

const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
const children: ChildProcess[] = [];

afterEach(() => {
  Object.defineProperty(process, 'platform', PLATFORM);
  refusedTools.clear();
  syncTools.length = 0;
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

function onPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...PLATFORM, value });
}

const spawnError = (code: string) => Object.assign(new Error(code), { code, syscall: 'spawn' });

/** A tool runner whose `ps` cannot start; any other tool gets `answer`. */
function withoutPs(code: string, answer: HostProcessRunCommand) {
  const tools: string[] = [];
  const runCommand: HostProcessRunCommand = async (cmd, args, options) => {
    tools.push(cmd);
    if (cmd === 'ps') throw spawnError(code);
    return await answer(cmd, args, options);
  };
  return { tools, runCommand };
}

const refusedPs = withoutPs('EPERM', runCmd);

test.each(['EPERM', 'EACCES'])('a macOS %s refusal of ps is answered by perl', async (code) => {
  onPlatform('darwin');
  let received: Parameters<HostProcessRunCommand> | undefined;
  const { tools, runCommand } = withoutPs(code, async (...call) => {
    received = call;
    return { stdout: '7 1 /usr/bin/node a b\n', stderr: '', exitCode: 0 };
  });
  assert.deepEqual(await listHostProcesses({ timeoutMs: 1234, runCommand }), [
    { pid: 7, ppid: 1, command: '/usr/bin/node a b' },
  ]);
  assert.deepEqual(tools, ['ps', '/usr/bin/perl']);
  const [, args, options] = received!;
  assert.equal(args.at(-1), 'pid=,ppid=,command=');
  expect(options).toMatchObject({ timeoutMs: 1234, maxBuffer: 1 << 26, allowFailure: false });
  assert.deepEqual(options.envOverrides, { LC_ALL: 'C.UTF-8', TZ: 'UTC' });
});

test.each([
  ['darwin', 'ENOENT'],
  ['linux', 'EPERM'],
] as const)('on %s a ps that fails with %s has no fallback', async (platform, code) => {
  onPlatform(platform);
  const { tools, runCommand } = withoutPs(code, runCmd);
  await expect(runHostPs([1], 'lstart=', { timeoutMs: 1000, runCommand })).rejects.toMatchObject({
    code,
  });
  assert.deepEqual(tools, ['ps']);
});

test('a refusal of both readers names the refused tool', async () => {
  onPlatform('darwin');
  const { runCommand } = withoutPs('EPERM', async () => {
    throw spawnError('EPERM');
  });
  await expect(runHostPs('all', 'pid=', { timeoutMs: 1000, runCommand })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: expect.stringContaining('/bin/ps'),
    details: { reason: 'process-table-refused', refusedTool: '/bin/ps' },
  });
});

test('a canceled fallback stays a cancellation', async () => {
  onPlatform('darwin');
  const controller = new AbortController();
  const canceled = new Error('canceled');
  const { runCommand } = withoutPs('EPERM', async () => {
    controller.abort();
    throw canceled;
  });
  await expect(
    runHostPs([1], 'pid=', { timeoutMs: 1000, runCommand, signal: controller.signal }),
  ).rejects.toBe(canceled);
});

test('blocking reads stay unknown when both readers are refused, and only the assertion throws', () => {
  onPlatform('darwin');
  refusedTools.set('/bin/ps', 'EPERM').set('/usr/bin/perl', 'EPERM');
  assert.equal(readProcessStartTime(process.pid), null);
  assert.equal(readProcessCommand(process.pid), null);
  assert.equal(readHostProcessIdentityObservations([process.pid]).size, 0);
  expect(assertProcessTableNotRefused).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'process-table-refused' }),
    }),
  );
  // An unread identity without a refusal is ordinary unknown evidence.
  refusedTools.set('/bin/ps', 'ETIMEDOUT');
  assertProcessTableNotRefused();
});

const COLUMNS = 'pid=,ppid=,state=,lstart=,command=';

async function rowsOf(pids: number[], runCommand?: HostProcessRunCommand): Promise<string[]> {
  const { stdout } = await runHostPs(pids, COLUMNS, { timeoutMs: 10_000, runCommand });
  // `ps` pads its columns and adds scheduling flags to the state; every reader ignores both.
  return stdout
    .trimEnd()
    .split('\n')
    .map((row) => row.trim().replace(/^(\d+) +(\d+) +(\S)\S* +(.{24}) +/, '$1 $2 $3 $4 '))
    .map((row) => row.replace(/^(\d+ \d+) [^ZT] /, '$1 R '))
    .sort();
}

/** Runs a Perl child and waits for the line it prints once it is ready. */
async function perlChild(script: string, args: string[] = [], env: Record<string, string> = {}) {
  const child = spawn('/usr/bin/perl', ['-e', `$| = 1; ${script}`, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  const [line] = await once(child.stdout!, 'data');
  return { pid: child.pid!, line: String(line).trim() };
}

test.runIf(process.platform === 'darwin')(
  'the perl reader answers as ps does for owned processes, in any locale and time zone',
  async () => {
    const args = [
      'two words',
      '',
      'line\nbreak\ttab',
      '\u001b[1m\u007f',
      String.raw`back\slash`,
      'żółć 🎉',
    ];
    const live = await perlChild('print "up"; sleep 60;', args);
    const parent = await perlChild('my $pid = fork; exit unless $pid; print $pid; sleep 60;');
    // macOS runs `/bin/sh` as another executable, which is no title written over the arguments.
    const shell = spawn('/bin/sh', ['-c', 'read -r line; :', 'A=1', 'B=2']);
    children.push(shell);
    const pids = [live.pid, parent.pid, Number(parent.line), shell.pid!];
    const zombieRow = await vi.waitFor(async () => {
      const row = (await rowsOf([pids[2]!]))[0]!;
      assert.match(row, / Z .*<defunct>$/);
      return row;
    });
    const expected = await rowsOf(pids);
    assert.equal(expected.length, 4);
    assert.ok(expected.some((row) => row.endsWith(' A=1 B=2')));
    assert.ok(expected.includes(zombieRow));
    for (const env of [{}, { LC_ALL: 'pl_PL.UTF-8', LANG: 'pl_PL.UTF-8', TZ: 'Asia/Tokyo' }]) {
      const host = { env: { ...process.env, ...env }, cwd: process.cwd() };
      const actual = await withCommandHost({ host, requestEnv: undefined }, async () => [
        await rowsOf(pids),
        await rowsOf(pids, refusedPs.runCommand),
      ]);
      assert.deepEqual(actual, [expected, expected]);
    }
    const token = readProcessStartTime(live.pid);
    refusedTools.set('/bin/ps', 'EPERM');
    assert.match(token ?? '', /^posix:/);
    assert.equal(readProcessStartTime(live.pid), token);
    assert.equal(syncTools.at(-1), '/usr/bin/perl');
  },
);

test.runIf(process.platform === 'darwin')(
  'the perl reader prints no environment and no arguments it cannot read',
  async () => {
    const env = { AGENT_DEVICE_TEST_SECRET: 'hunter2' };
    const { pid } = await perlChild(
      'print "up"; exec {"/bin/sleep"} "", "60";',
      ['an argument'],
      env,
    );
    const row = await vi.waitFor(async () => {
      const [read] = await rowsOf([pid], refusedPs.runCommand);
      assert.doesNotMatch(read!, /perl/);
      return read!;
    });
    assert.match(row, / 60$/);
    assert.doesNotMatch(row, /SECRET|hunter2/);
    const titled = await perlChild('$0 = "T" x 500; print "up"; sleep 60;', ['a', 'b'], env);
    assert.match((await rowsOf([titled.pid], refusedPs.runCommand))[0]!, / T+$/);
    // Another user's process: its start time is readable and its arguments are not.
    assert.match((await rowsOf([1], refusedPs.runCommand))[0]!, /^1 0 R .{24} \(launchd\)$/);
  },
);

test.runIf(process.platform === 'darwin')('a pid that does not exist has no row', async () => {
  const options = { timeoutMs: 10_000, runCommand: refusedPs.runCommand };
  assert.equal((await runHostPs([99_999_999], 'pid=', options)).stdout, '');
});
