import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, test, vi } from 'vitest';
import { runCmd, withCommandHost } from './exec.ts';
import type { HostProcessRunCommand } from './host-process-types.ts';
import { expandProcessTree } from '../process.ts';
import { captureHostEnvironment } from '../environment.ts';
import {
  isProcessAlive,
  isProcessGroupAlive,
  judgeProcessIdentity,
  listHostProcesses,
  parseHostProcessList,
  readHostProcessIdentityObservations,
  readProcessCommand,
  readProcessIdentityFacts,
  readProcessStartTime,
  runHostPs,
  signalPidsBestEffort,
  uniquePositivePids,
} from './host-process.ts';

test('isProcessAlive returns false for invalid pid', () => {
  assert.equal(isProcessAlive(-1), false);
});

test('isProcessGroupAlive returns false for invalid pid', () => {
  assert.equal(isProcessGroupAlive(-1), false);
});

test('readProcessStartTime returns value for current process', () => {
  const startTime = readProcessStartTime(process.pid);
  if (startTime === null) {
    assert.equal(readProcessCommand(process.pid), null);
    return;
  }
  assert.ok(startTime.length > 0);
});

// #4656: macOS `ps` renders `lstart` in the caller's locale and zone, so a daemon and a client
// under different ones disagreed on one live process.
test.skipIf(process.platform === 'win32')(
  'readers under different locales and time zones read one start token for a process',
  async () => {
    const readUnder = async (env: Record<string, string>) =>
      await withCommandHost(
        { host: { env: { ...process.env, ...env }, cwd: process.cwd() }, requestEnv: undefined },
        async () => [
          readProcessStartTime(process.pid),
          readHostProcessIdentityObservations([process.pid]).get(process.pid)?.startTime,
          (await readProcessIdentityFacts(process.pid)).startTime,
        ],
      );
    const [token, ...others] = await readUnder({ LC_ALL: 'C', TZ: 'UTC' });
    assert.match(token ?? '', /^(posix|linux):/);
    assert.deepEqual(others, [token, token]);
    assert.deepEqual(
      await readUnder({ LC_ALL: 'fr_FR.UTF-8', LANG: 'fr_FR.UTF-8', TZ: 'Pacific/Kiritimati' }),
      [token, token, token],
    );
  },
);

test('host process parser preserves command text after pid and parent pid', () => {
  assert.deepEqual(
    parseHostProcessList(
      [
        '  101     1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '  202   101 /tmp/chrome --type=renderer --flag value',
        '  303     0 /tmp/orphaned',
        'not a process',
      ].join('\n'),
    ),
    [
      {
        pid: 101,
        ppid: 1,
        command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      },
      { pid: 202, ppid: 101, command: '/tmp/chrome --type=renderer --flag value' },
      { pid: 303, ppid: undefined, command: '/tmp/orphaned' },
    ],
  );
});

test('host process listing uses injected command runner and returns parsed ps rows', async () => {
  const calls: Array<{ cmd: string; args: string[]; timeoutMs: number | undefined }> = [];
  const processes = await listHostProcesses({
    timeoutMs: 1234,
    runCommand: async (cmd, args, options) => {
      calls.push({ cmd, args, timeoutMs: options.timeoutMs });
      return { stdout: '  111     1 /usr/bin/node server.js\n', stderr: '', exitCode: 0 };
    },
  });

  assert.deepEqual(calls, [
    { cmd: 'ps', args: ['-ax', '-o', 'pid=,ppid=,command='], timeoutMs: 1234 },
  ]);
  assert.deepEqual(processes, [{ pid: 111, ppid: 1, command: '/usr/bin/node server.js' }]);
});

test('host process listing returns no processes when ps fails', async () => {
  const processes = await listHostProcesses({
    timeoutMs: 1234,
    runCommand: async () => ({ stdout: '  111     1 /usr/bin/node\n', stderr: '', exitCode: 1 }),
  });

  assert.deepEqual(processes, []);
});

test('process tree expansion includes descendants of matched roots', () => {
  const expanded = expandProcessTree(
    [101],
    [
      { pid: 101, ppid: 1, command: 'chrome' },
      { pid: 201, ppid: 101, command: 'Chrome Helper --type=renderer' },
      { pid: 301, ppid: 201, command: 'Chrome Helper --type=gpu' },
      { pid: 999, ppid: 1, command: 'Google Chrome' },
    ],
  );

  assert.deepEqual(
    expanded.map((processInfo) => processInfo.pid),
    [101, 201, 301],
  );
});

test('positive pid filtering de-duplicates invalid values and optional excluded pid', () => {
  assert.deepEqual(uniquePositivePids([3, -1, 0, 3, 4, 5], { excludePid: 4 }), [3, 5]);
});

test('best-effort signaling ignores invalid, current, and failed pids', () => {
  const calls: Array<{ pid: number; signal: string | number | undefined }> = [];
  const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    const numericPid = Number(pid);
    calls.push({ pid: numericPid, signal });
    if (numericPid === 202) {
      const error = new Error('not found') as NodeJS.ErrnoException;
      error.code = 'ESRCH';
      throw error;
    }
    return true;
  });

  try {
    assert.equal(signalPidsBestEffort([101, -1, 101, process.pid, 202], 'SIGTERM'), 1);
    assert.deepEqual(calls, [
      { pid: 101, signal: 'SIGTERM' },
      { pid: 202, signal: 'SIGTERM' },
    ]);
  } finally {
    killSpy.mockRestore();
  }
});

test('captureHostEnvironment copies the environment and reads the working directory once', () => {
  const source = {
    env: { HOME: '/home/a', EMPTY: undefined } as Record<string, string | undefined>,
    cwd: vi.fn(() => '/work'),
  };
  const host = captureHostEnvironment(source);

  source.env.HOME = '/home/b';
  source.env.ADDED = 'late';

  assert.deepEqual(host, { env: { HOME: '/home/a', EMPTY: undefined }, cwd: '/work' });
  assert.notEqual(host.env, source.env);
  assert.equal(source.cwd.mock.calls.length, 1);
});

// One row per verdict rule: `ours` needs every recorded claim read and matching.
const POSIX_TOKEN = 'posix:1794944547000';
test.each([
  [
    'both claims read and matching',
    { startTime: POSIX_TOKEN, matches: true },
    [POSIX_TOKEN, 'recorded'],
    'ours',
  ],
  [
    'only a start time recorded, read and matching',
    { startTime: POSIX_TOKEN },
    [POSIX_TOKEN, null],
    'ours',
  ],
  ['only a command recorded, read and matching', { matches: true }, [null, 'recorded'], 'ours'],
  [
    'a matching command beside an unread start time',
    { startTime: 'S1', matches: true },
    [null, 'recorded'],
    'unverified',
  ],
  [
    'a matching start time beside an unread command',
    { startTime: 'S1', matches: true },
    ['S1', null],
    'unverified',
  ],
  ['nothing read', { startTime: 'S1', matches: true }, [null, null], 'unverified'],
  ['nothing recorded', {}, ['S1', 'recorded'], 'unverified'],
  [
    'a recorded start time beside a mismatching command',
    { startTime: 'S1', matches: true },
    ['S1', 'other'],
    'unverified',
  ],
  [
    'an unread recorded start time beside a mismatching command',
    { startTime: 'S1', matches: true },
    [null, 'other'],
    'unverified',
  ],
  [
    'a contradicted start time in the same provenanced format',
    { startTime: 'posix:1763493000000', matches: true },
    ['posix:1763493001000', 'recorded'],
    'reassigned',
  ],
  [
    'a mismatching command with no start time recorded',
    { matches: true },
    ['S1', 'other'],
    'reassigned',
  ],
] as const)('judgeProcessIdentity: %s', (_name, recorded, [startTime, command], verdict) => {
  const expected = {
    ...('startTime' in recorded ? { startTime: recorded.startTime } : {}),
    ...('matches' in recorded ? { matches: (observed: string) => observed === 'recorded' } : {}),
  };
  assert.equal(judgeProcessIdentity(expected, { startTime, command, zombie: false }), verdict);
});

test('judgeProcessIdentity reads a zombie as exited whatever else the host says', () => {
  assert.equal(
    judgeProcessIdentity({ startTime: 'S1' }, { startTime: 'S2', command: null, zombie: true }),
    'exited',
  );
});

test('judgeProcessIdentity treats a legacy raw record against a provenanced read as unverified', () => {
  // Records written before the provenance pin hold a raw `ps -o lstart` rendering: fr_FR prints
  // `mar. 17 nov. 19:42:27 2026`, locales that omit HH:mm:ss print no clock at all, and even the
  // C-locale C form carries no comparable provenance. None proves a different lifetime, so the
  // verdict is unverified — never reassigned, and never permission to signal.
  const facts = { startTime: 'posix:1763493000000', command: null, zombie: false };
  assert.equal(
    judgeProcessIdentity({ startTime: 'mar. 17 nov. 19:42:27 2026' }, facts),
    'unverified',
  );
  assert.equal(judgeProcessIdentity({ startTime: '17 nov. 2026' }, facts), 'unverified');
  assert.equal(
    judgeProcessIdentity({ startTime: 'tir. 17. nov. 19:42:27 2026' }, facts),
    'unverified',
  );
  assert.equal(
    judgeProcessIdentity({ startTime: 'Tue Nov 17 19:42:27 2026' }, facts),
    'unverified',
  );
});

// The fallback for a macOS that refuses to start `ps` (#2376).
const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
const children: ChildProcess[] = [];

afterEach(() => {
  Object.defineProperty(process, 'platform', PLATFORM);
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

test('a fallback that times out is no refusal', async () => {
  onPlatform('darwin');
  const { runCommand } = withoutPs(
    'EPERM',
    async (_cmd, _args, options) =>
      await runCmd(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options),
  );
  const read = runHostPs([1], 'pid=', { timeoutMs: 20, runCommand });
  await expect(read).rejects.toMatchObject({ details: { timeoutMs: 20 } });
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
  },
);

test.runIf(process.platform === 'darwin')(
  'rewritten titles and empty first arguments read as ps reads them',
  async () => {
    const env = { VARIABLE: 'value' };
    const titled = await perlChild('$0 = "T" x 500; print "up"; sleep 60;', ['a', 'A=1'], env);
    const unnamed = spawn('/bin/sleep', ['60'], { argv0: '', env, stdio: 'ignore' });
    children.push(unnamed);
    await once(unnamed, 'spawn');
    const pids = [titled.pid, unnamed.pid!];
    assert.deepEqual(await rowsOf(pids, refusedPs.runCommand), await rowsOf(pids));
  },
);

test.runIf(process.platform === 'darwin')(
  'arguments the host withholds are no command, and only the list names the process',
  async () => {
    const read = async (pids: number[] | 'all', columns: string) =>
      (await runHostPs(pids, columns, { timeoutMs: 10_000, runCommand: refusedPs.runCommand }))
        .stdout;
    assert.equal((await read([1], 'command=')).trim(), '');
    assert.match(await read([1], 'pid=,state=,lstart='), /^1 R .{24}\n$/);
    assert.match(await read('all', 'pid=,ppid=,command='), /^1 0 \(launchd\)$/m);
  },
);

test.runIf(process.platform === 'darwin').for([
  ['a home folder with accents', '/Users/Zoé Żak/Ü/日本語 🎉', true],
  ['a decomposed accent', '/Users/Zoe\u0301', true],
  ['a byte order mark', 'x/src/daemon.ts\uFEFFx', false],
  ['a zero-width joiner', '/tmp/👩\u200D💻.mp4', false],
  ['a C1 control', 'x\u0085', false],
] as const)('%s reads as ps reads it, or not at all', async ([, argument, readable]) => {
  const { pid } = await perlChild('print "up"; sleep 60;', [argument]);
  const commandOf = async (runCommand?: HostProcessRunCommand) =>
    (await runHostPs([pid], 'command=', { timeoutMs: 10_000, runCommand })).stdout.trim();
  const rendered = await commandOf();
  assert.equal(rendered.endsWith(argument), readable);
  assert.equal(await commandOf(refusedPs.runCommand), readable ? rendered : '');
});

/** Runs the real script against kernel answers written as Perl, on any host that has Perl. */
async function readKernelAnswers(
  pids: readonly number[] | 'all',
  answers: { table: string; own?: string; arguments?: string },
): Promise<string> {
  const { table, own = OWN_ROW, arguments: area = 'undef' } = answers;
  const prelude = `BEGIN {
    sub answer { pack 'q x28 C x3 i x199 Z17 x300 i x84', @_ }
    *CORE::GLOBAL::syscall = sub {
      my ($kind, $scope, $pid) = unpack 'x4 i*', $_[1];
      my $data = $kind == 49 ? ${area} : $scope == 1 && $pid == $$ ? ${own} : ${table};
      return -1 unless defined $data;
      substr($_[3], 0, length $data) = $data;
      $_[4] = pack 'Q', length $data;
      return 0;
    };
  }`;
  const { runCommand } = withoutPs('EPERM', async (cmd, [flags, e, script, ...rest], options) =>
    runCmd(cmd, [flags!, e!, prelude + script!, ...rest], options),
  );
  const columns = answers.arguments ? 'command=' : 'pid=,ppid=';
  return (await runHostPs(pids, columns, { timeoutMs: 10_000, runCommand })).stdout;
}

const OWN_ROW = `answer(time, 2, $$, 'perl', getppid)`;
const ROW = `answer(1, 2, 42, 'a', 7)`;
test.skipIf(process.platform === 'win32').for([
  ['one complete record', [42], { table: ROW }, '42 7\n'],
  ['no record', [42], { table: `''` }, ''],
  ['a short record', [42], { table: `substr(${ROW}, 0, 640)` }, undefined],
  ['two records', [42], { table: `${ROW} x 2` }, undefined],
  ['another process', [42], { table: `answer(1, 2, 43, 'a', 7)` }, undefined],
  ['no record of its own', [42], { table: ROW, own: `''` }, undefined],
  ['a moved birth field', [42], { table: ROW, own: OWN_ROW.replace('time', '0') }, undefined],
  ['a whole list', 'all', { table: `${ROW} . ${OWN_ROW}` }, /^42 7\n\d+ \d+\n$/],
  ['a partial list', 'all', { table: `${OWN_ROW} . 'x' x 640` }, undefined],
  ['a refused list', 'all', { table: 'undef' }, undefined],
  ['a list without its reader', 'all', { table: ROW }, undefined],
  ['a list with a wrong parent', 'all', { table: `answer(time, 2, $$, 'perl', 0)` }, undefined],
] as const)('the perl reader judges %s', async ([, pids, answers, expected]) => {
  onPlatform('darwin');
  const read = readKernelAnswers(pids, answers);
  if (expected === undefined) {
    await expect(read).rejects.toMatchObject({ details: { reason: 'process-table-refused' } });
  } else if (typeof expected === 'string') assert.equal(await read, expected);
  else assert.match(await read, expected);
});

test.skipIf(process.platform === 'win32').for([
  ['every counted argument', 3, String.raw`node\0a\0\0HOME=/\0`, 'node a \n'],
  ['a missing argument', 3, String.raw`node\0/x/src/daemon.ts\0`, '\n'],
  ['an unterminated argument', 2, String.raw`node\0/x/src/daemon.ts`, '\n'],
  ['no count', 0, String.raw`node\0a\0`, '\n'],
  ['a negative count', -1, String.raw`node\0a\0`, '\n'],
  ['invalid UTF-8', 2, String.raw`node\0\xff\0`, '\n'],
] as const)('the perl reader judges an argument area with %s', async ([, count, text, command]) => {
  onPlatform('darwin');
  const area = String.raw`pack('i', ${count}) . "/bin/node\0\0\0\0${text}"`;
  assert.equal(await readKernelAnswers([42], { table: ROW, arguments: area }), command);
});

test.runIf(process.platform === 'darwin')('a pid that does not exist has no row', async () => {
  const options = { timeoutMs: 10_000, runCommand: refusedPs.runCommand };
  assert.equal((await runHostPs([99_999_999], 'pid=', options)).stdout, '');
});
