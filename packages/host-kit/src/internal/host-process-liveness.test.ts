import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { capture, decode } from 'unique-pid';
import { afterEach, beforeEach, test, vi } from 'vitest';

const { mockRunCmdSync, mockRunCmd, mockIsCommandTimeoutError } = vi.hoisted(() => ({
  mockRunCmdSync: vi.fn(),
  mockRunCmd: vi.fn(),
  mockIsCommandTimeoutError: vi.fn(),
}));

vi.mock('./exec.ts', async () => {
  const actual = await vi.importActual<typeof import('./exec.ts')>('./exec.ts');
  return {
    ...actual,
    runCmd: mockRunCmd,
    runCmdSync: mockRunCmdSync,
    isCommandTimeoutError: mockIsCommandTimeoutError,
  };
});

import {
  isProcessZombie,
  listHostProcesses,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessCommand,
  readProcessStartTime,
  readProcessIdentities,
  readProcessIdentityFacts,
  processStartTimesDiffer,
} from './host-process.ts';
import {
  classifyProcessIdentityReadFailure,
  isProcessIdentityReadRefusal,
} from './owner-identity.ts';
import { mockLinuxProcessStatAbsent } from './host-proc.fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

const readFile = fs.readFileSync;

function psReturns(stdout: string, exitCode = 0): void {
  mockRunCmdSync.mockReturnValue({ stdout, stderr: '', exitCode });
}

/** The canonical token a pinned C-form lstart parses to: the probe pins TZ=UTC, so parse as UTC. */
function posixToken(y: number, mo: number, d: number, h: number, mi: number, s: number): string {
  return `posix:${Date.UTC(y, mo, d, h, mi, s)}`;
}

/** Answers the two batched identity reads: state and start time, and the command line. */
function psAnswersIdentity(rows: { identity?: string; command?: string }): void {
  mockRunCmd.mockImplementation(async (_cmd: string, args: string[]) => {
    const value = args[3] === 'pid=,command=' ? rows.command : rows.identity;
    return { stdout: value ?? '', stderr: '', exitCode: value === undefined ? 1 : 0 };
  });
}

const PINNED_PS_COMMANDS: readonly string[] = ['/bin/ps', '/run/current-system/sw/bin/ps'];

function psInstalledAt(installed: readonly string[]): void {
  vi.spyOn(fs, 'accessSync').mockImplementation((candidate) => {
    if (!installed.includes(String(candidate))) throw new Error(`ENOENT: ${String(candidate)}`);
  });
}

const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;

/** A Linux host, on any runner, whose `/proc` answers exactly these pids, with these states. */
function linuxHostWithProc(states: Readonly<Record<number, string>>): void {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'linux' });
  mockProcReads((path) => {
    if (path === '/proc/sys/kernel/random/boot_id') return 'test-boot\n';
    const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(path)?.[1]);
    const state = states[pid];
    if (state === undefined) throw new Error('ENOENT');
    return `${pid} (a) b) ${state} ${Array(18).fill('0').join(' ')} ${pid}00 0`;
  });
}

/** A Linux host on any runner: macOS identity answers from the addon boundary, so the ps-parse cases pin the platform. */
function linuxIdentityHost(): void {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'linux' });
}

/** One fake for the identity reader's file reads, blocking and off the event loop. */
function mockProcReads(read: (path: string) => string): void {
  vi.spyOn(fs, 'readFileSync').mockImplementation((path) => read(String(path)));
  vi.spyOn(fs.promises, 'readFile').mockImplementation(async (path) => read(String(path)));
}

beforeEach(() => {
  mockLinuxProcessStatAbsent();
  mockRunCmdSync.mockReset();
  mockRunCmd.mockReset();
  mockIsCommandTimeoutError.mockReset();
  mockIsCommandTimeoutError.mockReturnValue(false);
  vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
    // The ps fixture must not borrow the real host's identity for a fabricated pid.
    if (String(args[0]) === '/proc/sys/kernel/random/boot_id') throw new Error('ENOENT');
    return readFile(...args);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
});

test('isProcessZombie detects the Z state code with trailing flags', () => {
  linuxIdentityHost();
  psReturns('ZN  \n');
  assert.equal(isProcessZombie(4242), true);
});

test('isProcessZombie treats running states and ps failures as not zombie', () => {
  linuxIdentityHost();
  psReturns('Ss  \n');
  assert.equal(isProcessZombie(4242), false);
  psReturns('', 1);
  assert.equal(isProcessZombie(4242), false);
  mockRunCmdSync.mockImplementation(() => {
    throw new Error('ps timed out');
  });
  assert.equal(isProcessZombie(4242), false);
});

test('isProcessZombie returns false for an invalid pid without invoking ps', () => {
  assert.equal(isProcessZombie(-1), false);
  assert.equal(mockRunCmdSync.mock.calls.length, 0);
});

test('reads many process identities from one ps snapshot', () => {
  linuxIdentityHost();
  psReturns(`4242 Ss   Mon Aug 10 20:00:00 2026
4343 ZN   Mon Aug 10 20:01:00 2026
`);

  const observations = readHostProcessIdentityObservations([4242, 4343, 4242]);

  assert.deepEqual(observations.get(4242), {
    state: 'Ss',
    startTime: posixToken(2026, 7, 10, 20, 0, 0),
  });
  assert.deepEqual(observations.get(4343), {
    state: 'ZN',
    startTime: posixToken(2026, 7, 10, 20, 1, 0),
  });
  assert.equal(mockRunCmdSync.mock.calls.length, 1);
  assert.ok(PINNED_PS_COMMANDS.includes(mockRunCmdSync.mock.calls[0]?.[0]));
  assert.deepEqual(mockRunCmdSync.mock.calls[0]?.[1], [
    '-p',
    '4242,4343',
    '-o',
    'pid=,state=,lstart=',
  ]);
});

test('the async snapshot answers the same observations from one awaited ps run', async () => {
  linuxIdentityHost();
  mockRunCmd.mockImplementation(async (_cmd: string, args: readonly string[]) => {
    assert.deepEqual(args, ['-p', '4242,4343', '-o', 'pid=,state=,lstart=']);
    return {
      stdout: `4242 Ss   Mon Aug 10 20:00:00 2026
4343 ZN   Mon Aug 10 20:01:00 2026
`,
      stderr: '',
      exitCode: 0,
    };
  });

  const observations = await readHostProcessIdentityObservationsAsync([4242, 4343, 4242]);

  assert.deepEqual(observations.get(4242), {
    state: 'Ss',
    startTime: posixToken(2026, 7, 10, 20, 0, 0),
  });
  assert.deepEqual(observations.get(4343), {
    state: 'ZN',
    startTime: posixToken(2026, 7, 10, 20, 1, 0),
  });
  assert.equal(mockRunCmd.mock.calls.length, 1);
  assert.equal(mockRunCmdSync.mock.calls.length, 0, 'the async probe never blocks the loop');
});

test('an async snapshot that is not answered is unknown evidence, not an empty fleet', async () => {
  linuxIdentityHost();
  mockRunCmd.mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });
  assert.equal((await readHostProcessIdentityObservationsAsync([4242])).size, 0);
  mockRunCmd.mockRejectedValue(new Error('ps timed out'));
  assert.equal((await readHostProcessIdentityObservationsAsync([4242])).size, 0);
});

test('no pid to ask about means no process tool runs at all', async () => {
  assert.equal((await readHostProcessIdentityObservationsAsync([])).size, 0);
  assert.equal((await readHostProcessIdentityObservationsAsync([-1, 0])).size, 0);
  assert.equal(mockRunCmd.mock.calls.length, 0);
  assert.equal(mockRunCmdSync.mock.calls.length, 0);
});

test('the ownership read spends the budget its caller names on both batched reads', async () => {
  linuxIdentityHost();
  psAnswersIdentity({
    identity: '4242 Ss   Mon Aug 10 20:00:00 2026\n',
    command: '4242 /bin/simctl io recordVideo out.mp4\n',
  });

  const facts = await readProcessIdentityFacts(4242, 5_000);

  assert.deepEqual(facts, {
    startTime: posixToken(2026, 7, 10, 20, 0, 0),
    command: '/bin/simctl io recordVideo out.mp4',
    zombie: false,
  });
  assert.deepEqual(
    mockRunCmd.mock.calls.map((call) => call[1]),
    [
      ['-p', '4242', '-o', 'pid=,state=,lstart='],
      ['-p', '4242', '-o', 'pid=,command='],
    ],
  );
  for (const call of mockRunCmd.mock.calls) {
    assert.equal(call[2]?.timeoutMs, 5_000);
  }
});

test('one identity read answers a whole fleet from two ps runs', async () => {
  linuxIdentityHost();
  // procps pads a one-digit day with a space; the command keeps its own spaces, and a pid the host
  // did not list stays unknown.
  psAnswersIdentity({
    identity: [
      '  101 Ss   Mon Nov  9 10:00:00 2026',
      '  202 Z+   Tue Nov 10 08:30:00 2026',
      '',
    ].join('\n'),
    command: [
      '  101 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless',
      '  202 [chrome] <defunct>',
      '',
    ].join('\n'),
  });

  const facts = await readProcessIdentities([101, 202, 303, 101]);

  assert.deepEqual(
    [...facts.entries()],
    [
      [
        101,
        {
          startTime: posixToken(2026, 10, 9, 10, 0, 0),
          command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless',
          zombie: false,
        },
      ],
      [
        202,
        {
          startTime: posixToken(2026, 10, 10, 8, 30, 0),
          command: '[chrome] <defunct>',
          zombie: true,
        },
      ],
      [303, { startTime: null, command: null, zombie: null }],
    ],
  );
  assert.deepEqual(
    mockRunCmd.mock.calls.map((call) => call[1]),
    [
      ['-p', '101,202,303', '-o', 'pid=,state=,lstart='],
      ['-p', '101,202,303', '-o', 'pid=,command='],
    ],
  );
  assert.equal(mockRunCmdSync.mock.calls.length, 0, 'the identity read never blocks the loop');
});

test('the ownership read reports an unanswered host as unknown, not as absence', async () => {
  linuxIdentityHost();
  mockRunCmd.mockRejectedValue(new Error('/bin/ps timed out after 5000ms'));

  assert.deepEqual(await readProcessIdentityFacts(4242, 5_000), {
    startTime: null,
    command: null,
    zombie: null,
  });
});

test('the ownership read leaves the zombie question open when only the state is unreadable', async () => {
  linuxIdentityHost();
  psAnswersIdentity({ command: '4242 /bin/simctl io recordVideo out.mp4\n' });

  assert.deepEqual(await readProcessIdentityFacts(4242, 5_000), {
    startTime: null,
    command: '/bin/simctl io recordVideo out.mp4',
    zombie: null,
  });
});

test('the ownership read answers the zombie question from the state field', async () => {
  linuxIdentityHost();
  psAnswersIdentity({ identity: '4242 ZN Mon Aug 10 20:00:00 2026\n', command: '4242 y\n' });

  assert.deepEqual(await readProcessIdentityFacts(4242), {
    startTime: posixToken(2026, 7, 10, 20, 0, 0),
    command: 'y',
    zombie: true,
  });
  assert.ok(PINNED_PS_COMMANDS.includes(mockRunCmd.mock.calls[0]?.[0]));
  assert.equal(mockRunCmd.mock.calls[0]?.[2]?.timeoutMs, 1_000);
});

test('a host without /bin/ps reads identity through the NixOS system profile procps', async () => {
  linuxIdentityHost();
  psInstalledAt(['/run/current-system/sw/bin/ps']);
  psReturns('4242 Ss   Mon Aug 10 20:00:00 2026\n');
  psAnswersIdentity({ identity: '4242 Ss Mon Aug 10 20:01:00 2026\n', command: '4242 y\n' });

  assert.equal(
    readHostProcessIdentityObservations([4242]).get(4242)?.startTime,
    posixToken(2026, 7, 10, 20, 0, 0),
  );
  assert.equal((await readProcessIdentityFacts(4242)).startTime, posixToken(2026, 7, 10, 20, 1, 0));
  assert.equal(mockRunCmdSync.mock.calls[0]?.[0], '/run/current-system/sw/bin/ps');
  for (const call of mockRunCmd.mock.calls) {
    assert.equal(call[0], '/run/current-system/sw/bin/ps');
  }
});

test('a host with no pinned ps still runs /bin/ps and never resolves ps from PATH', () => {
  linuxIdentityHost();
  psInstalledAt([]);
  psReturns('', 1);

  assert.equal(isProcessZombie(4242), false);
  assert.equal(mockRunCmdSync.mock.calls[0]?.[0], '/bin/ps');
});

test('a host with both pinned ps binaries keeps running /bin/ps', () => {
  linuxIdentityHost();
  psInstalledAt(['/bin/ps', '/run/current-system/sw/bin/ps']);
  psReturns('Ss  \n');

  assert.equal(isProcessZombie(4242), false);
  assert.equal(mockRunCmdSync.mock.calls[0]?.[0], '/bin/ps');
});

for (const probe of ['single', 'sync', 'async'] as const) {
  test.skipIf(process.platform !== 'linux')(
    `Linux ${probe} identity survives a wall-clock step`,
    async () => {
      mockProcReads((path) => {
        if (path === '/proc/sys/kernel/random/boot_id') return 'test-boot\n';
        if (path === '/proc/4242/stat') {
          return `4242 (a) b) S ${Array(18).fill('0').join(' ')} 5371442 0`;
        }
        throw new Error('ENOENT');
      });
      const read = async () => {
        if (probe === 'single') return readProcessStartTime(4242);
        const rows =
          probe === 'sync'
            ? readHostProcessIdentityObservations([4242])
            : await readHostProcessIdentityObservationsAsync([4242]);
        return rows.get(4242)?.startTime;
      };
      for (const time of ['Mon Nov  9 23:54:54 2026', 'Mon Nov  9 23:54:58 2026']) {
        const stdout = probe === 'single' ? time : `4242 Ss ${time}`;
        psReturns(stdout);
        mockRunCmd.mockResolvedValue({ stdout, stderr: '', exitCode: 0 });
        assert.equal(await read(), 'linux:test-boot:5371442');
      }
    },
  );
}

for (const [psState, procState, zombie] of [
  ['Z', 'S', false],
  ['S', 'Z', true],
] as const) {
  test.skipIf(process.platform !== 'linux')(
    `Linux state follows the /proc read that gave the start token (ps ${psState}, /proc ${procState})`,
    async () => {
      // A pid reused between the ps snapshot and the /proc read must not pair one lifetime's
      // start token with the other lifetime's state.
      mockProcReads((path) => {
        if (path === '/proc/sys/kernel/random/boot_id') return 'test-boot\n';
        if (path === '/proc/4242/stat') {
          return `4242 (a) ${procState} ${Array(18).fill('0').join(' ')} 5371442 0`;
        }
        throw new Error('ENOENT');
      });
      const row = `4242 ${psState} Mon Nov  9 23:54:54 2026\n`;
      psAnswersIdentity({ identity: row, command: '4242 y\n' });

      assert.deepEqual(await readProcessIdentityFacts(4242), {
        startTime: 'linux:test-boot:5371442',
        command: 'y',
        zombie,
      });
    },
  );
}

test.skipIf(process.platform !== 'linux')(
  'Linux identities fall back to lstart when proc is unreadable or malformed',
  async () => {
    for (const stat of [
      null,
      '4242 (broken) S 0',
      `4242 (broken) S ${Array(18).fill('0').join(' ')} nope`,
    ]) {
      mockProcReads((path) => {
        if (path === '/proc/sys/kernel/random/boot_id') return 'test-boot\n';
        if (stat === null) throw new Error('ENOENT');
        return stat;
      });
      const lstart = 'Mon Aug 10 20:00:00 2026';
      const expected = posixToken(2026, 7, 10, 20, 0, 0);
      psReturns(lstart);
      assert.equal(readProcessStartTime(4242), expected);
      psReturns(`4242 Ss ${lstart}`);
      mockRunCmd.mockResolvedValue({ stdout: `4242 Ss ${lstart}`, stderr: '', exitCode: 0 });
      assert.equal(readHostProcessIdentityObservations([4242]).get(4242)?.startTime, expected);
      assert.equal(
        (await readHostProcessIdentityObservationsAsync([4242])).get(4242)?.startTime,
        expected,
      );
      vi.restoreAllMocks();
    }
  },
);

for (const probe of ['sync', 'async'] as const) {
  const observe = async (pids: number[]) => [
    ...(probe === 'sync'
      ? readHostProcessIdentityObservations(pids)
      : await readHostProcessIdentityObservationsAsync(pids)),
  ];
  const probeMock = probe === 'sync' ? mockRunCmdSync : mockRunCmd;
  const psAnswers = (stdout: string, exitCode = 0) => {
    const result = { stdout, stderr: '', exitCode };
    probeMock.mockReturnValue(probe === 'sync' ? result : Promise.resolve(result));
  };
  const psRuns = () =>
    [...mockRunCmdSync.mock.calls, ...mockRunCmd.mock.calls].map((call) => call[1]);
  const live = [101, { state: 'S', startTime: 'linux:test-boot:10100' }];

  test(`a Linux ${probe} snapshot of pids /proc answers runs no ps`, async () => {
    linuxHostWithProc({ 101: 'S', 202: 'Z' });

    assert.deepEqual(await observe([101, 202, 101]), [
      live,
      [202, { state: 'Z', startTime: 'linux:test-boot:20200' }],
    ]);
    assert.deepEqual(psRuns(), []);
  });

  test(`a Linux ${probe} snapshot asks one ps only about the pids /proc left unread`, async () => {
    linuxHostWithProc({ 101: 'S' });
    // 303 and 404 are listed by ps alone, 505 renders no token, and 606 is gone.
    psAnswers(`303 Ss Mon Aug 10 20:00:00 2026
404 Z Mon Aug 10 20:01:00 2026
505 Ss 17 nov. 2026
`);

    assert.deepEqual(await observe([303, 101, 404, 505, 606]), [
      live,
      [303, { state: 'Ss', startTime: posixToken(2026, 7, 10, 20, 0, 0) }],
      [404, { state: 'Z', startTime: posixToken(2026, 7, 10, 20, 1, 0) }],
    ]);
    assert.deepEqual(psRuns(), [['-p', '303,404,505,606', '-o', 'pid=,state=,lstart=']]);
    assert.equal(probeMock.mock.calls.length, 1);
  });

  test(`a Linux ${probe} snapshot keeps /proc answers when ps answers nothing`, async () => {
    linuxHostWithProc({ 101: 'S' });
    psAnswers('', 1);
    assert.deepEqual(await observe([101, 606]), [live]);

    probeMock.mockImplementation(() => {
      throw new Error('ps timed out');
    });
    assert.deepEqual(await observe([101, 606]), [live]);
    assert.equal(psRuns().length, 2);
  });
}

for (const probe of ['sync', 'async'] as const) {
  for (const [psState, procState] of [
    ['Z', 'S'],
    ['S', 'Z'],
  ] as const) {
    test(`a Linux ${probe} snapshot reads a listed pid again after a failed first read (ps ${psState}, /proc ${procState})`, async () => {
      linuxHostWithProc({});
      let statReads = 0;
      mockProcReads((path) => {
        if (path === '/proc/sys/kernel/random/boot_id') return 'test-boot\n';
        if (++statReads === 1) throw new Error('EIO');
        return `303 (a) ${procState} ${Array(18).fill('0').join(' ')} 30300 0`;
      });
      const row = `303 ${psState} Mon Aug 10 20:00:00 2026\n`;
      psReturns(row);
      psAnswersIdentity({ identity: row });

      const observations =
        probe === 'sync'
          ? readHostProcessIdentityObservations([303])
          : await readHostProcessIdentityObservationsAsync([303]);

      assert.deepEqual(
        [...observations],
        [[303, { state: procState, startTime: 'linux:test-boot:30300' }]],
      );
      assert.equal(statReads, 2);
    });
  }
}

test('Linux async identity reads never block on /proc', async () => {
  linuxHostWithProc({ 101: 'S' });
  psAnswersIdentity({ identity: '303 Ss Mon Aug 10 20:00:00 2026\n', command: '303 y\n' });
  const blockingReads = () => vi.mocked(fs.readFileSync).mock.calls.length;

  assert.equal((await readHostProcessIdentityObservationsAsync([101, 303])).size, 2);
  assert.equal((await readProcessIdentities([101, 303])).get(303)?.command, 'y');
  assert.equal(blockingReads(), 0);

  // The control: the blocking snapshot reads the boot id and the stat line this way.
  readHostProcessIdentityObservations([101]);
  assert.equal(blockingReads(), 2);
});

/** The `-o` value of a ps call. */
function psFieldOf(args: readonly string[]): string {
  return args.find((arg) => arg.endsWith('=')) ?? '';
}

test('every host ps read pins LC_ALL=C.UTF-8 and TZ=UTC, so a C-locale daemon reads the UTF-8 command another daemon recorded', async () => {
  linuxIdentityHost();
  // BSD/macOS ps renders non-ASCII argv bytes as escapes in the C locale and as text in a UTF-8
  // locale, and a daemon inherits its client's locale. A record written under one locale must
  // match the next daemon's read, or recovery leaves the recorded process running.
  const utf8Command = '/cache/bin/ios-usb-capture --device-name Michał’s iPhone';
  const escapeLikeCLocalePs = (text: string) =>
    text.replaceAll(/[^\u0020-\u007E]/g, (ch) => `M-C${ch}`);
  // The caller's own locale is C, as for a daemon a client without LANG started.
  const commandFor = (options?: { envOverrides?: NodeJS.ProcessEnv }) =>
    options?.envOverrides?.LC_ALL === 'C.UTF-8' ? utf8Command : escapeLikeCLocalePs(utf8Command);
  mockRunCmdSync.mockImplementation(
    (_cmd: string, args: readonly string[], options?: { envOverrides?: NodeJS.ProcessEnv }) => {
      const field = psFieldOf(args);
      if (field === 'pid=,state=,lstart=')
        return { stdout: '4242 Ss   Mon Aug 10 20:00:00 2026\n', stderr: '', exitCode: 0 };
      if (field === 'lstart=')
        return { stdout: 'Mon Aug 10 20:00:00 2026\n', stderr: '', exitCode: 0 };
      if (field === 'command=')
        return { stdout: `${commandFor(options)}\n`, stderr: '', exitCode: 0 };
      return { stdout: 'Ss\n', stderr: '', exitCode: 0 };
    },
  );
  mockRunCmd.mockImplementation(
    async (
      _cmd: string,
      args: readonly string[],
      options?: { envOverrides?: NodeJS.ProcessEnv },
    ) => {
      const field = psFieldOf(args);
      if (field === 'pid=,ppid=,command=')
        return { stdout: `4242 1 ${commandFor(options)}\n`, stderr: '', exitCode: 0 };
      if (field.includes('command='))
        return { stdout: `4242 ${commandFor(options)}\n`, stderr: '', exitCode: 0 };
      return { stdout: '4242 Ss   Mon Aug 10 20:00:00 2026\n', stderr: '', exitCode: 0 };
    },
  );

  readHostProcessIdentityObservations([4242]);
  await readHostProcessIdentityObservationsAsync([4242]);
  assert.equal((await readProcessIdentityFacts(4242)).command, utf8Command);
  assert.equal(readProcessStartTime(4242), posixToken(2026, 7, 10, 20, 0, 0));
  assert.equal(readProcessCommand(4242), utf8Command);
  isProcessZombie(4242);
  assert.deepEqual(await listHostProcesses({ timeoutMs: 1_000 }), [
    { pid: 4242, ppid: 1, command: utf8Command },
  ]);

  const calls = [...mockRunCmdSync.mock.calls, ...mockRunCmd.mock.calls];
  assert.ok(calls.length > 0);
  for (const call of calls) {
    const field = psFieldOf(call[1] ?? []);
    assert.deepEqual(
      call[2]?.envOverrides,
      { LC_ALL: 'C.UTF-8', TZ: 'UTC' },
      `ps read (${field}) must pin LC_ALL=C.UTF-8 and TZ=UTC over the inherited env`,
    );
    assert.equal(call[2]?.env, undefined, 'the pin must be an override, not a whole env');
  }
});

test.runIf(process.platform !== 'win32')(
  'a C-form lstart read canonicalizes on the UTC clock whatever zone the reader process runs in',
  () => {
    linuxIdentityHost();
    mockRunCmdSync.mockImplementation((_cmd: string, args: readonly string[]) => ({
      stdout:
        String(args[3]) === 'lstart='
          ? 'Mon Aug 10 20:00:00 2026\n'
          : '4242 Ss   Mon Aug 10 20:00:00 2026\n',
      stderr: '',
      exitCode: 0,
    }));
    const baseline = readHostProcessIdentityObservations([4242]).get(4242)?.startTime;
    assert.equal(baseline, posixToken(2026, 7, 10, 20, 0, 0));
    const originalTz = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati';
    try {
      // The probe pins TZ=UTC for the ps child and the parser reads the fields as UTC, so the
      // reader's own zone must not move the token.
      assert.equal(readHostProcessIdentityObservations([4242]).get(4242)?.startTime, baseline);
      assert.equal(readProcessStartTime(4242), baseline);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  },
);

test('a start time ps renders in a form this build cannot parse is unknown evidence', async () => {
  linuxIdentityHost();
  // A raw rendering has no source, so it must never reach a comparison as a token.
  mockRunCmdSync.mockImplementation((_cmd: string, args: readonly string[]) => ({
    stdout:
      psFieldOf(args) === 'lstart='
        ? 'mar. 17 nov. 19:42:27 2026\n'
        : '4242 Ss   mar. 17 nov. 19:42:27 2026\n',
    stderr: '',
    exitCode: 0,
  }));
  psAnswersIdentity({ identity: '4242 Ss   17 nov. 2026\n', command: '4242 y\n' });

  assert.equal(readProcessStartTime(4242), null);
  assert.equal(readHostProcessIdentityObservations([4242]).has(4242), false);
  assert.deepEqual(await readProcessIdentityFacts(4242), {
    startTime: null,
    command: 'y',
    zombie: null,
  });
});

test('only two start times in the same provenanced format prove different lifetimes', () => {
  const cForm = 'Tue Nov 17 19:42:27 2026';
  const french = 'mar. 17 nov. 19:42:27 2026'; // fr_FR rendering, with a clock
  const frenchNoClock = '17 nov. 2026'; // locales that omit HH:mm:ss entirely
  const norwegian = 'tir. 17. nov. 19:42:27 2026'; // nb_NO renders the clock with dots
  // Raw historical renderings are unqualified: none proves a different lifetime, not even two
  // raw C-form values one second apart.
  assert.equal(processStartTimesDiffer(cForm, 'Tue Nov 17 19:42:28 2026'), false);
  assert.equal(processStartTimesDiffer(french, cForm), false);
  assert.equal(processStartTimesDiffer(cForm, frenchNoClock), false);
  assert.equal(processStartTimesDiffer(french, norwegian), false);
  assert.equal(processStartTimesDiffer(french, frenchNoClock), false);
  // Two tokens in one provenanced format still prove a difference.
  assert.equal(processStartTimesDiffer('posix:1763493000000', 'posix:1763493001000'), true);
  assert.equal(processStartTimesDiffer('linux:boot:1', 'linux:boot:2'), true);
  assert.equal(processStartTimesDiffer('202610081234567890129', '202701010000000000009'), true);
  // A `posix:` second and a `macos:` instant of the same lifetime are different sources: nothing.
  assert.equal(
    processStartTimesDiffer(
      'macos:0f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f:1763493000:1',
      'posix:1763493000000',
    ),
    false,
  );
  // Mixed formats and unreadable values prove nothing.
  assert.equal(processStartTimesDiffer(cForm, 'posix:1763493000000'), false);
  assert.equal(processStartTimesDiffer('posix:1763493000000', cForm), false);
  assert.equal(processStartTimesDiffer(cForm, 'linux:boot:1'), false);
  assert.equal(processStartTimesDiffer('posix:1763493000000', null), false);
  assert.equal(processStartTimesDiffer('posix:1763493000000', 'posix:1763493000000'), false);
});

test.each([
  'posix:corrupt',
  'posix:',
  'posix:1763493000500', // not a whole second
  'posix:01763493000000',
  'posix:-1763493000000',
  'posix:1763493000000.0',
  'posix:1.763493e12',
  'posix:9007199254740993000', // not a safe integer
  ' posix:1763493001000',
  'macos:corrupt',
  'macos:-:1', // no sub-second remainder
  'macos:-:01:1', // a leading zero the addon never writes
  'macos:-:1:1234567', // the remainder past microseconds
  'macos:0F1C2D3E-4A5B-4C6D-8E7F-0A1B2C3D4E5F:1:1', // an uppercase UUID is not the addon's form
])('a stored %s is not a valid start token and proves no different lifetime', (stored) => {
  assert.equal(processStartTimesDiffer(stored, 'posix:1763493000000'), false);
  assert.equal(processStartTimesDiffer('posix:1763493000000', stored), false);
  assert.equal(processStartTimesDiffer(stored, 'posix:corrupt-too'), false);
});

const MACOS_BOOT = '0f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const BIRTH = `macos:${MACOS_BOOT}:1763493000:1`;
const OTHER_BIRTH = 'macos:1f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f:1763493000:1';
const NO_BOOT = 'macos:-:1763493000:1';

test.each([
  // The sub-second remainder alone proves a difference within one boot.
  ['one boot, births a microsecond apart', BIRTH, `macos:${MACOS_BOOT}:1763493000:2`, true],
  // Boot visibility alone must never masquerade as a different lifetime.
  ['identical births across a missing boot UUID', BIRTH, NO_BOOT, false],
  ['the missing UUID in the other direction', NO_BOOT, BIRTH, false],
  ['two visible boots at one birth instant', BIRTH, OTHER_BIRTH, true],
  // Different birth instants prove a difference with or without boot visibility.
  ['two missing boots, births a second apart', NO_BOOT, 'macos:-:1763493001:1', true],
  ['a missing UUID beside different births', NO_BOOT, `macos:${MACOS_BOOT}:1763493001:1`, true],
] as const)('macOS start tokens: %s', (_label, left, right, differs) => {
  assert.equal(processStartTimesDiffer(left, right), differs);
  assert.equal(processStartTimesDiffer(right, left), differs);
});

// #2376: the failure of a read that never ran, captured at the read that lost the evidence.

/** An ordinary errno fixture: the shape the reads' exec layer leaves behind, without any AppError. */
function errnoError(code: string): Error {
  return Object.assign(new Error(`spawn refused with ${code}`), { code });
}

test('the observer meets the read that never ran, in exactly one launch', () => {
  psInstalledAt(PINNED_PS_COMMANDS);
  mockRunCmdSync.mockImplementation(() => {
    throw errnoError('EPERM');
  });
  // The command field is read the same everywhere: the addon seam answers start times only, so
  // this exercises the evidence channel on every platform.
  const observed: Array<{ error: unknown; tool: string }> = [];
  assert.equal(
    readProcessCommand(4242, undefined, (failure) => observed.push(failure)),
    null,
  );
  assert.equal(observed.length, 1);
  assert.equal((observed[0]!.error as NodeJS.ErrnoException).code, 'EPERM');
  assert.ok(PINNED_PS_COMMANDS.includes(observed[0]!.tool));
  assert.equal(
    mockRunCmdSync.mock.calls.length,
    1,
    'the evidence is the read itself, never a second probe',
  );
});

test('a table without the pid observes nothing', () => {
  psInstalledAt(PINNED_PS_COMMANDS);
  mockRunCmdSync.mockReturnValue({ stdout: '', stderr: '', exitCode: 1 });
  const observed: unknown[] = [];
  assert.equal(
    readProcessStartTime(4242, (failure) => observed.push(failure)),
    null,
  );
  assert.deepEqual(observed, []);
});

test('a rejected pid launches nothing and observes nothing', () => {
  for (const pid of [0, -1, 1.5, Number.NaN]) {
    assert.equal(
      readProcessStartTime(pid, () => assert.fail(`observed for ${pid}`)),
      null,
    );
  }
  assert.equal(mockRunCmdSync.mock.calls.length, 0);
});

test('the command read observes its refused start-check and its refused command read in order', () => {
  linuxIdentityHost();
  psInstalledAt(PINNED_PS_COMMANDS);
  // A refused start-check ends the read unread, exactly where the plain read returns nothing.
  mockRunCmdSync.mockImplementation(() => {
    throw errnoError('EPERM');
  });
  let observed = 0;
  assert.equal(
    readProcessCommand(4242, 'posix:1', () => (observed += 1)),
    null,
  );
  assert.equal(observed, 1);
  assert.equal(mockRunCmdSync.mock.calls.length, 1);

  // A readable but different start time is a mismatch, not a refused read.
  mockRunCmdSync.mockReset();
  mockRunCmdSync.mockReturnValue({
    stdout: 'Mon Aug 10 20:00:00 2026\n',
    stderr: '',
    exitCode: 0,
  });
  observed = 0;
  assert.equal(
    readProcessCommand(4242, 'posix:1', () => (observed += 1)),
    null,
  );
  assert.equal(observed, 0);
  assert.equal(mockRunCmdSync.mock.calls.length, 1);

  // A matching start time reads the command, and a refusal there is observed.
  mockRunCmdSync.mockReset();
  mockRunCmdSync.mockImplementation((_cmd: string, args: readonly string[]) => {
    if (args[3] === 'lstart=')
      return { stdout: 'Mon Aug 10 20:00:00 2026\n', stderr: '', exitCode: 0 };
    throw errnoError('EPERM');
  });
  observed = 0;
  assert.equal(
    readProcessCommand(4242, posixToken(2026, 7, 10, 20, 0, 0), () => (observed += 1)),
    null,
  );
  assert.equal(observed, 1);
  assert.equal(mockRunCmdSync.mock.calls.length, 2);
});

test('the classifier names the errno the read met, and never its message', () => {
  const tool = '/bin/ps';
  assert.deepEqual(classifyProcessIdentityReadFailure({ error: errnoError('EPERM'), tool }), {
    reason: 'process-identity-read-denied',
    tool,
    errno: 'EPERM',
  });
  assert.deepEqual(classifyProcessIdentityReadFailure({ error: errnoError('EACCES'), tool }), {
    reason: 'process-identity-read-denied',
    tool,
    errno: 'EACCES',
  });
  assert.deepEqual(classifyProcessIdentityReadFailure({ error: errnoError('ENOENT'), tool }), {
    reason: 'process-identity-tool-missing',
    tool,
    errno: 'ENOENT',
  });
  // exec leaves the errno under its own error: the walk finds it there.
  const wrapped = new Error('Failed to run /bin/ps', { cause: errnoError('EPERM') });
  assert.deepEqual(classifyProcessIdentityReadFailure({ error: wrapped, tool }), {
    reason: 'process-identity-read-denied',
    tool,
    errno: 'EPERM',
  });
  assert.deepEqual(classifyProcessIdentityReadFailure({ error: new Error('mystery'), tool }), {
    reason: 'process-identity-read-failed',
    tool,
  });
  mockIsCommandTimeoutError.mockReturnValueOnce(true);
  assert.deepEqual(classifyProcessIdentityReadFailure({ error: new Error('deadlined'), tool }), {
    reason: 'process-identity-read-timeout',
    tool,
  });
});

test('the classifier names the real exec failures of a refused spawn and a missing tool', async () => {
  // The real exec layer, not a hand-built shape: a non-executable file and a missing path.
  const { runCmdSync: realRunCmdSync } =
    await vi.importActual<typeof import('./exec.ts')>('./exec.ts');
  const dir = mkdtempForTestSync('agent-device-identity-errno-');
  try {
    const notExecutable = path.join(dir, 'ps');
    fs.writeFileSync(notExecutable, '#!/bin/sh\n');
    fs.chmodSync(notExecutable, 0o644);
    let refused: unknown;
    try {
      realRunCmdSync(notExecutable, [], { allowFailure: true });
    } catch (error) {
      refused = error;
    }
    assert.ok(refused instanceof Error, 'expected the refused spawn to throw');
    assert.deepEqual(classifyProcessIdentityReadFailure({ error: refused, tool: notExecutable }), {
      reason: 'process-identity-read-denied',
      tool: notExecutable,
      errno: 'EACCES',
    });
    let missing: unknown;
    try {
      realRunCmdSync(path.join(dir, 'no-such-tool'), [], { allowFailure: true });
    } catch (error) {
      missing = error;
    }
    assert.ok(missing instanceof Error, 'expected the missing tool to throw');
    assert.deepEqual(classifyProcessIdentityReadFailure({ error: missing, tool: 'no-such-tool' }), {
      reason: 'process-identity-tool-missing',
      tool: 'no-such-tool',
      errno: 'ENOENT',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only a host refusal counts as a refusal for the disclosure gates', () => {
  const tool = '/bin/ps';
  assert.equal(
    isProcessIdentityReadRefusal({
      reason: 'process-identity-read-denied',
      tool,
      errno: 'EPERM',
    }),
    true,
  );
  assert.equal(
    isProcessIdentityReadRefusal({
      reason: 'process-identity-tool-missing',
      tool,
      errno: 'ENOENT',
    }),
    true,
  );
  // A read that ran and failed, or ran out of time, stays ordinary unknown evidence.
  assert.equal(
    isProcessIdentityReadRefusal({ reason: 'process-identity-read-timeout', tool }),
    false,
  );
  assert.equal(
    isProcessIdentityReadRefusal({ reason: 'process-identity-read-failed', tool, errno: 'EBUSY' }),
    false,
  );
});

// #2376: on macOS the typed boundary answers identity in-process and the process table is never consulted.
// These run on real synthetic owned children; the expected token comes from unique-pid's own answer.

const macosOnly = process.platform === 'darwin' ? test : test.skip;

/** The `macos:` token unique-pid encodes for `pid`, or null when it names no lifetime. */
function addonMacosToken(pid: number): string | null {
  const captured = capture(pid);
  if (!captured.ok) return null;
  const decoded = decode(captured.value);
  if (!decoded.ok || decoded.value.platform !== 'darwin') return null;
  return `macos:${decoded.value.bootId ?? '-'}:${decoded.value.startTime}`;
}

macosOnly('the macOS identity read never consults the process table for a live child', async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The sandbox boundary: the process table never answers, sync or async.
    mockRunCmdSync.mockImplementation(() => {
      throw errnoError('EPERM');
    });
    mockRunCmd.mockImplementation(async () => {
      throw errnoError('EPERM');
    });
    const token = readProcessStartTime(child.pid!);
    assert.match(token ?? '', /^macos:/, 'the boundary answers with a boot token');
    assert.equal(token, addonMacosToken(child.pid!));
    assert.deepEqual(readHostProcessIdentityObservations([child.pid!]).get(child.pid!), {
      state: 'S',
      startTime: token,
    });
    assert.deepEqual(await readProcessIdentityFacts(child.pid!), {
      startTime: token,
      command: null,
      zombie: false,
    });
    assert.equal(isProcessZombie(child.pid!), false);
  } finally {
    child.stdin?.end();
    await once(child, 'exit');
  }
});

macosOnly('an unreaped zombie stays ambiguous: no lifetime, and no zombie claim', async () => {
  // A perl holder forks a child that exits by itself and sleeps without wait: a true zombie.
  const holder = spawn(
    '/bin/sh',
    ['-c', `/usr/bin/perl -e '$|=1; $p=fork(); exit 0 if !$p; print "$p\\n"; sleep 4;'`],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  try {
    const [pidLine] = await once(holder.stdout!, 'data');
    const zombiePid = Number(pidLine.toString().trim());
    await new Promise((resolve) => setTimeout(resolve, 600));
    mockRunCmdSync.mockImplementation(() => {
      throw errnoError('EPERM');
    });
    // The addon names no lifetime for the zombie, and gone-beside-kill(0) is no independent state:
    // the reads answer nothing and the zombie question stays open rather than guessed.
    assert.equal(readProcessStartTime(zombiePid), null);
    assert.equal(isProcessZombie(zombiePid), false);
    assert.equal(readHostProcessIdentityObservations([zombiePid]).has(zombiePid), false);
    assert.deepEqual(await readProcessIdentityFacts(zombiePid), {
      startTime: null,
      command: null,
      zombie: null,
    });
  } finally {
    holder.kill('SIGKILL');
    await once(holder, 'exit');
  }
});
