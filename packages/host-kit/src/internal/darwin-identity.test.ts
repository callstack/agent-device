import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { bindDaemonIdentityObserver, listHostProcessIdentities } from './darwin-identity.ts';
import {
  isProcessZombie,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessCommand,
  readProcessIdentities,
  readProcessStartTime,
} from './host-process.ts';
import { runCmd, runCmdSync } from './exec.ts';
import type { DarwinIdentityObserver } from './host-process-types.ts';

vi.mock('./exec.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exec.ts')>();
  return {
    ...actual,
    runCmdSync: vi.fn(actual.runCmdSync),
    runCmd: vi.fn(actual.runCmd),
  };
});

// The reader answers only on a Darwin host, and the tests run on every platform: the pin makes
// the host question one the stub controls, and the unbound rows keep the table answers honest.
const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;

function pinDarwin(): void {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
}

function restorePlatform(): void {
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
}

afterEach(() => {
  bindDaemonIdentityObserver(undefined);
  restorePlatform();
  vi.restoreAllMocks();
});

const BIRTH = '1797717675:293870';
const TOKEN = `macos:${BIRTH}`;

type ObservationOverrides = Partial<{
  status: string;
  errno: string;
  state: string;
  birth: string;
  command: string | null;
  commandOutcome: string;
  commandErrno: string;
}>;

/** A stub reader that records every pid it was asked and answers one observation shape. */
function stubObserver(
  overrides: ObservationOverrides = {},
  list: () => ReadonlyArray<{ pid: number; ppid: number }> = () => [],
): DarwinIdentityObserver & { asked: number[] } {
  const asked: number[] = [];
  return {
    asked,
    observe: (pid) => {
      asked.push(pid);
      return {
        status: 'found',
        errno: '',
        state: 'S',
        birth: BIRTH,
        command: `/observed/${pid}`,
        commandOutcome: 'read',
        commandErrno: '',
        ...overrides,
      };
    },
    list,
  };
}

test('the bound reader answers the start time, the command and the zombie state', () => {
  pinDarwin();
  const observer = stubObserver();
  bindDaemonIdentityObserver(observer);
  assert.equal(readProcessStartTime(4_242_424), TOKEN);
  assert.equal(readProcessCommand(4_242_424, TOKEN), '/observed/4242424');
  assert.equal(isProcessZombie(4_242_424), false);
  // Each read is one observation: the command read validates its expected birth in the same answer.
  assert.deepEqual(observer.asked, [4_242_424, 4_242_424, 4_242_424]);

  bindDaemonIdentityObserver(stubObserver({ state: 'Z' }));
  assert.equal(isProcessZombie(4_242_424), true);
});

test('one observation answers the recorded birth and the command it carried', () => {
  pinDarwin();
  // A changing reader: the first answer names the recorded lifetime, later answers a replacement.
  const answers = [
    { birth: '1797717675:293870', command: '/observed/original' },
    { birth: '1797717676:293871', command: '/observed/replacement' },
  ];
  let observations = 0;
  bindDaemonIdentityObserver({
    observe: () => {
      const answer = answers[Math.min(observations, answers.length - 1)]!;
      observations += 1;
      return {
        status: 'found',
        errno: '',
        state: 'S',
        birth: answer.birth,
        command: answer.command,
        commandOutcome: 'read',
        commandErrno: '',
      };
    },
    list: () => [],
  });
  // One answer validates the recorded birth and its command together; a second read never happens.
  assert.equal(readProcessCommand(4_242_424, TOKEN), '/observed/original');
  assert.equal(observations, 1);
  // A recorded birth no answer carries returns nothing, from the one observation it took.
  assert.equal(readProcessCommand(4_242_424, 'macos:1797717677:293872'), null);
  assert.equal(observations, 2);
});

test('a command the reader did not read never travels with a birth', () => {
  pinDarwin();
  // Every outcome but a successful argv read leaves the command unknown, even beside a stale string.
  for (const commandOutcome of ['denied', 'failed', 'gone', 'malformed', '']) {
    bindDaemonIdentityObserver(
      stubObserver({ command: '/observed/stale', commandOutcome, commandErrno: 'EACCES' }),
    );
    assert.equal(readProcessCommand(4_242_424, TOKEN), null, commandOutcome);
  }
  bindDaemonIdentityObserver(stubObserver({ commandOutcome: 'read' }));
  assert.equal(readProcessCommand(4_242_424, TOKEN), '/observed/4242424');
});

test('a command the reader cannot match stays unreadable, never a different process command', () => {
  pinDarwin();
  bindDaemonIdentityObserver(stubObserver());
  // A recorded birth from another lifetime or another reader answers nothing.
  assert.equal(readProcessCommand(4_242_424, 'posix:1797717675000'), null);
  assert.equal(readProcessCommand(4_242_424, 'macos:1797717676:293871'), null);
});

test('a refused read reports its typed refusal at the read that lost the evidence', () => {
  pinDarwin();
  const refusals: Array<{ reason: string; tool: string; errno?: string }> = [];
  bindDaemonIdentityObserver(stubObserver({ status: 'denied', errno: 'EPERM' }));
  assert.equal(
    readProcessStartTime(4_242_424, (refusal) => refusals.push(refusal)),
    null,
  );
  assert.deepEqual(refusals, [
    { reason: 'process-identity-read-denied', tool: 'darwin-process-identity', errno: 'EPERM' },
  ]);

  // A failed read ran and failed: unknown evidence, never a refusal.
  refusals.length = 0;
  bindDaemonIdentityObserver(stubObserver({ status: 'failed', errno: 'EIO' }));
  assert.equal(
    readProcessStartTime(4_242_424, (refusal) => refusals.push(refusal)),
    null,
  );
  assert.deepEqual(refusals, []);

  // The command read refuses on its own outcome, beside the identity it answers.
  refusals.length = 0;
  bindDaemonIdentityObserver(
    stubObserver({ command: null, commandOutcome: 'denied', commandErrno: 'EACCES' }),
  );
  assert.equal(
    readProcessCommand(4_242_424, TOKEN, (refusal) => refusals.push(refusal)),
    null,
  );
  assert.deepEqual(refusals, [
    { reason: 'process-identity-read-denied', tool: 'darwin-process-identity', errno: 'EACCES' },
  ]);
});

test('the batch answers every pid from the reader and keeps an unanswered pid unknown', async () => {
  pinDarwin();
  const asked: number[] = [];
  bindDaemonIdentityObserver({
    observe: (pid) => {
      asked.push(pid);
      return pid === 2
        ? {
            status: 'failed',
            errno: '',
            state: '',
            birth: '',
            command: null,
            commandOutcome: '',
            commandErrno: '',
          }
        : {
            status: 'found',
            errno: '',
            state: 'S',
            birth: BIRTH,
            command: '/observed/daemon',
            commandOutcome: 'read',
            commandErrno: '',
          };
    },
    list: () => [],
  });
  const facts = await readProcessIdentities([1, 2], 500);
  assert.deepEqual(facts.get(1), {
    startTime: TOKEN,
    command: '/observed/daemon',
    zombie: false,
  });
  // The unanswered pid stays in the map as unknown evidence, never absent.
  assert.deepEqual(facts.get(2), { startTime: null, command: null, zombie: null });
  assert.deepEqual(asked, [1, 2], 'one reader call per pid, no process-table read between them');
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
  assert.equal(vi.mocked(runCmdSync).mock.calls.length, 0);
});

test('the snapshots answer state and birth from the reader, sync and async', async () => {
  pinDarwin();
  bindDaemonIdentityObserver(stubObserver());
  const sync = readHostProcessIdentityObservations([4_242_424]);
  assert.deepEqual(sync.get(4_242_424), { state: 'S', startTime: TOKEN });
  const async = await readHostProcessIdentityObservationsAsync([4_242_424]);
  assert.deepEqual(async.get(4_242_424), { state: 'S', startTime: TOKEN });
  assert.equal(vi.mocked(runCmd).mock.calls.length, 0);
});

test('an observation outside the exact sets answers nothing', () => {
  pinDarwin();
  // A malformed birth, an unknown state, an unknown status and a reader that throws all stay
  // unknown evidence: the strict sets refuse to widen into a proof.
  for (const overrides of [
    { birth: '0:1' },
    { birth: '-1:2' },
    { birth: '1:1000000' },
    { birth: '99999999999999999999:1' },
    { state: 'X' },
    { state: '' },
    { status: 'malformed' },
    { status: 'changed' },
    { status: 'garbage' },
  ]) {
    bindDaemonIdentityObserver(stubObserver(overrides));
    assert.equal(readProcessStartTime(4_242_424), null, JSON.stringify(overrides));
    assert.equal(readProcessCommand(4_242_424, TOKEN), null, JSON.stringify(overrides));
  }
  bindDaemonIdentityObserver({
    observe: () => {
      throw new Error('addon fault');
    },
    list: () => [],
  });
  assert.equal(readProcessStartTime(4_242_424), null);
});

test('the listing answers the bounded table only for a bound reader', () => {
  pinDarwin();
  assert.equal(listHostProcessIdentities(), null, 'no reader, no listing');
  bindDaemonIdentityObserver(
    stubObserver({}, () => [
      { pid: 1, ppid: 0 },
      { pid: 4_242_424, ppid: 1 },
    ]),
  );
  assert.deepEqual(listHostProcessIdentities(), [
    { pid: 1, ppid: 0, command: '' },
    { pid: 4_242_424, ppid: 1, command: '' },
  ]);
  bindDaemonIdentityObserver(
    stubObserver({}, () => {
      throw new Error('listing fault');
    }),
  );
  assert.equal(listHostProcessIdentities(), null, 'a listing that throws answers nothing');
});

const LSTART_ROW = { stdout: 'Sat Dec 20 08:24:36 2026', stderr: '', exitCode: 0 };

test('without a bound reader the process table answers, on Darwin like everywhere else', async () => {
  pinDarwin();
  const ps = vi.mocked(runCmdSync);
  const exec = vi.mocked(runCmd);
  ps.mockImplementation(() => LSTART_ROW);
  assert.match(readProcessStartTime(4_242_424) ?? '', /^posix:/);
  exec.mockImplementation(async (_command, args) =>
    args.includes('pid=,command=')
      ? { stdout: '4242424 /observed/daemon', stderr: '', exitCode: 0 }
      : { stdout: '4242424 S Sat Dec 20 08:24:36 2026', stderr: '', exitCode: 0 },
  );
  const facts = await readProcessIdentities([4_242_424]);
  assert.match(facts.get(4_242_424)?.startTime ?? '', /^posix:/);
  assert.equal(facts.get(4_242_424)?.command, '/observed/daemon');
});

test('the reader never answers off Darwin, bound or not', () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'linux' });
  const ps = vi.mocked(runCmdSync);
  ps.mockImplementation(() => LSTART_ROW);
  bindDaemonIdentityObserver(stubObserver());
  assert.match(readProcessStartTime(4_242_424) ?? '', /^posix:/);
  assert.equal(listHostProcessIdentities(), null);
});
