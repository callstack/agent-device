import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, vi } from 'vitest';
import { runCmd, runCmdSync } from './exec.ts';
import { classifyProcessIdentityReadFailure } from './owner-identity.ts';
import {
  bindDaemonIdentityObserver,
  bindDarwinIdentityObserver,
  isProcessZombie,
  listHostProcessIdentities,
  readDarwinIdentity,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessCommand,
  readProcessIdentityFacts,
  readProcessIdentities,
  readProcessStartTime,
  runWithDarwinIdentityScope,
} from './host-process.ts';
import type { DarwinIdentityObservation } from './host-process-types.ts';

// The no-plugin fallback runs real `ps` calls; these tests answer them from a script.
vi.mock('./exec.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exec.ts')>();
  return {
    ...actual,
    runCmdSync: vi.fn(actual.runCmdSync),
    runCmd: vi.fn(actual.runCmd),
  };
});

const macosOnly = process.platform === 'darwin' ? test : test.skip;

const BIRTH = '1797717675:293870';
const LSTART = 'Sat Dec 20 08:24:36 2026';

macosOnly('the no-plugin fallback answers one validated row and fails closed', () => {
  const ps = vi.mocked(runCmdSync);
  try {
    ps.mockImplementation(() => ({
      stdout: `Z  ${LSTART}  /bin/sh -c read x`,
      stderr: '',
      exitCode: 0,
    }));
    const identity = readDarwinIdentity(4_242_424);
    assert.equal(ps.mock.calls.length, 1, 'one spawn answers birth, state and command');
    assert.deepEqual(identity, {
      outcome: 'observed',
      state: 'Z',
      startTime: `posix:${Date.UTC(2026, 11, 20, 8, 24, 36)}`,
      command: '/bin/sh -c read x',
    });
    ps.mockImplementation(() => ({
      stdout: `Ss  ${LSTART}  /bin/sh -c read x`,
      stderr: '',
      exitCode: 0,
    }));
    assert.equal(
      (readDarwinIdentity(4_242_429) as { state?: string }).state,
      'Ss',
      'a legitimate state modifier is answered',
    );
    ps.mockImplementation(() => ({
      stdout: `Is  ${LSTART}  /bin/sh -c read x`,
      stderr: '',
      exitCode: 0,
    }));
    assert.equal(
      (readDarwinIdentity(4_242_432) as { state?: string }).state,
      'Is',
      'an idle daemon answers its state',
    );
    ps.mockImplementation(() => ({
      stdout: `Is+ ${LSTART}  /bin/sh -c read x`,
      stderr: '',
      exitCode: 0,
    }));
    assert.equal(
      (readDarwinIdentity(4_242_433) as { state?: string }).state,
      'Is+',
      'idle with modifiers answers',
    );
    ps.mockImplementation(() => ({
      stdout: `S? ${LSTART}  /bin/sh -c read x`,
      stderr: '',
      exitCode: 0,
    }));
    assert.deepEqual(
      readDarwinIdentity(4_242_434),
      { outcome: 'unanswered' },
      'a malformed state suffix stays unknown',
    );
    ps.mockImplementation(() => ({
      stdout: `?  ${LSTART}  /repo/dist/src/daemon.js`,
      stderr: '',
      exitCode: 0,
    }));
    assert.deepEqual(
      readDarwinIdentity(4_242_428),
      { outcome: 'unanswered' },
      'an unknown state proves nothing, even with a matching daemon command',
    );
    ps.mockImplementation(() => ({ stdout: 'garbage', stderr: '', exitCode: 0 }));
    assert.deepEqual(
      readDarwinIdentity(4_242_425),
      { outcome: 'unanswered' },
      'an unparseable row is unknown evidence, never absence',
    );
    ps.mockImplementation(() => {
      throw Object.assign(new Error('refused'), { code: 'EPERM' });
    });
    const denied = readDarwinIdentity(4_242_426);
    assert.equal(denied.outcome, 'unanswered');
    if (denied.outcome !== 'unanswered') return;
    assert.ok(denied.failure);
    assert.equal(denied.failure.tool, '/bin/ps');
    assert.equal((denied.failure.error as NodeJS.ErrnoException).code, 'EPERM');
    ps.mockImplementation(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    assert.deepEqual(readDarwinIdentity(4_242_427), { outcome: 'released' });
    ps.mockImplementation(() => ({ stdout: '', stderr: 'ps: diagnostic', exitCode: 1 }));
    const withDiagnostics = readDarwinIdentity(4_242_430);
    assert.equal(
      withDiagnostics.outcome,
      'unanswered',
      'a nonzero exit with diagnostics is not proof of release',
    );
    if (withDiagnostics.outcome !== 'unanswered') return;
    assert.ok(withDiagnostics.failure, 'the run that answered diagnostics keeps its evidence');
    assert.equal(withDiagnostics.failure.tool, '/bin/ps');
    assert.equal(
      classifyProcessIdentityReadFailure(withDiagnostics.failure).reason,
      'process-identity-read-failed',
    );
    assert.doesNotMatch(
      (withDiagnostics.failure.error as Error).message,
      /ps: diagnostic/,
      'the message never carries the raw diagnostics',
    );
    ps.mockImplementation(() => ({ stdout: '', stderr: '', exitCode: 1, signal: 'SIGTERM' }));
    const signaled = readDarwinIdentity(4_242_431);
    assert.equal(signaled.outcome, 'unanswered', 'a signaled ps run is not proof of release');
    if (signaled.outcome !== 'unanswered') return;
    assert.ok(signaled.failure, 'the run that died on a signal keeps its evidence');
    assert.match((signaled.failure.error as Error).message, /signal SIGTERM/);
  } finally {
    ps.mockReset();
    ps.mockClear();
  }
});

macosOnly('an explicit read budget shortens the process-table read and never extends it', () => {
  const ps = vi.mocked(runCmdSync);
  ps.mockImplementation(() => ({
    stdout: `Ss  ${LSTART}  /bin/sh -c watch`,
    stderr: '',
    exitCode: 0,
  }));
  try {
    readDarwinIdentity(4_242_432, 250);
    assert.equal(
      (ps.mock.calls[0]![2] as { timeoutMs?: number }).timeoutMs,
      250,
      'the read carries the smaller budget',
    );
    readDarwinIdentity(4_242_433, 5_000);
    assert.equal(
      (ps.mock.calls[1]![2] as { timeoutMs?: number }).timeoutMs,
      1_000,
      'the read keeps its own ceiling',
    );
    readDarwinIdentity(4_242_434);
    assert.equal(
      (ps.mock.calls[2]![2] as { timeoutMs?: number }).timeoutMs,
      1_000,
      'an unbounded caller keeps the ceiling',
    );
  } finally {
    ps.mockReset();
    ps.mockClear();
  }
});

macosOnly('the async snapshots without an observer stay on the budgeted batch paths', async () => {
  const ps = vi.mocked(runCmdSync);
  ps.mockClear();
  const observations = await readHostProcessIdentityObservationsAsync([process.pid]);
  assert.equal(ps.mock.calls.length, 0, 'the async snapshot spawns no synchronous per-pid read');
  assert.ok(observations.get(process.pid)?.startTime, 'the batch path answered the pid');
  await readProcessIdentityFacts(process.pid);
  assert.equal(ps.mock.calls.length, 0, 'the facts read stays off the synchronous path');
});

macosOnly('the sync snapshot without an observer keeps one batched ps call for N pids', () => {
  const ps = vi.mocked(runCmdSync);
  try {
    ps.mockImplementation(() => ({ stdout: `11 S ${LSTART}\n`, stderr: '', exitCode: 0 }));
    const observations = readHostProcessIdentityObservations([11, 22, 33]);
    assert.equal(ps.mock.calls.length, 1, 'one batched snapshot answers every pid');
    assert.deepEqual(ps.mock.calls[0]?.[1], ['-p', '11,22,33', '-o', 'pid=,state=,lstart=']);
    assert.deepEqual(observations.get(11), {
      state: 'S',
      startTime: `posix:${Date.UTC(2026, 11, 20, 8, 24, 36)}`,
    });
    assert.equal(observations.has(22), false, 'only the pid with a row is answered');
  } finally {
    ps.mockReset();
    ps.mockClear();
  }
});

macosOnly('the async identity read batches its pids and honours the supplied budget', async () => {
  const cmd = vi.mocked(runCmd);
  try {
    cmd.mockImplementation(async () => ({ stdout: '', stderr: '', exitCode: 1 }));
    await readProcessIdentities([11, 22], { timeoutMs: 4321 });
    assert.equal(cmd.mock.calls.length, 2, 'the identity and command batches, both batched');
    for (const [command, args, options] of cmd.mock.calls) {
      assert.equal(command, '/bin/ps');
      assert.deepEqual([args[0], args[1]], ['-p', '11,22'], 'one call names every pid');
      assert.equal(
        (options as { timeoutMs?: number }).timeoutMs,
        4321,
        'the supplied budget reaches the ps read',
      );
    }
  } finally {
    cmd.mockReset();
    cmd.mockClear();
  }
});

function found(over: Partial<DarwinIdentityObservation> = {}): DarwinIdentityObservation {
  return {
    status: 'found',
    errno: '',
    state: 'S',
    birth: BIRTH,
    command: '/repo/dist/src/daemon.js',
    commandOutcome: 'read',
    commandErrno: '',
    ...over,
  };
}

macosOnly(
  'without a registered observer the process table answers the same typed shape',
  async () => {
    assert.equal(listHostProcessIdentities(), null, 'no plugin, no native listing');
    const child = spawn('/bin/sh', ['-c', 'read x'], { stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const identity = readDarwinIdentity(child.pid!);
      assert.equal(identity.outcome, 'observed');
      if (identity.outcome !== 'observed') return;
      assert.match(identity.startTime, /^posix:\d+$/, 'the ps lstart token');
      assert.equal(identity.command, '/bin/sh -c read x');
      assert.equal(identity.state.length > 0, true);
      assert.equal(readProcessStartTime(child.pid!), identity.startTime);
      assert.equal(readProcessCommand(child.pid!), '/bin/sh -c read x');
      assert.deepEqual(readHostProcessIdentityObservations([child.pid!]).get(child.pid!), {
        state: identity.state,
        startTime: identity.startTime,
      });
      const facts = await readProcessIdentityFacts(child.pid!);
      assert.equal(facts.startTime, identity.startTime);
      assert.equal(facts.command, '/bin/sh -c read x');
    } finally {
      child.kill();
      await once(child, 'exit');
    }
    assert.equal(readDarwinIdentity(-1).outcome, 'released');
  },
);

macosOnly(
  'the invocation scope binds the observer for its reads and discloses its refusals',
  async () => {
    await runWithDarwinIdentityScope(async () => {
      bindDarwinIdentityObserver({
        observe: (pid) =>
          pid === 7
            ? found({
                state: 'Z',
                command: null,
                commandOutcome: 'denied',
                commandErrno: 'EPERM',
              })
            : found({ command: `argv of ${pid}` }),
        list: () => [
          { pid: 7, ppid: 1 },
          { pid: 8, ppid: 1 },
        ],
      });
      const identity = readDarwinIdentity(8);
      assert.deepEqual(identity, {
        outcome: 'observed',
        state: 'S',
        startTime: `macos:${BIRTH}`,
        command: 'argv of 8',
      });
      assert.equal(readProcessStartTime(8), `macos:${BIRTH}`);
      assert.equal(readProcessCommand(8), 'argv of 8');
      assert.equal(readProcessCommand(8, 'macos:other'), null);
      assert.equal(isProcessZombie(7), true);
      assert.deepEqual(await readProcessIdentityFacts(7), {
        startTime: `macos:${BIRTH}`,
        command: null,
        zombie: true,
      });
      assert.deepEqual(readHostProcessIdentityObservations([7]).get(7), {
        state: 'Z',
        startTime: `macos:${BIRTH}`,
      });
      const disclosed: unknown[] = [];
      assert.equal(
        readProcessCommand(7, `macos:${BIRTH}`, (failure) => disclosed.push(failure)),
        null,
      );
      assert.equal(disclosed.length, 1, 'the refusal discloses once');
      const failure = disclosed[0] as { error: Error & { code?: string }; tool: string };
      assert.equal(failure.tool, 'darwin-process-identity');
      assert.equal(failure.error.message, 'the command read answered denied');
      assert.equal(failure.error.code, 'EPERM');
      assert.deepEqual(listHostProcessIdentities(), [
        { pid: 7, ppid: 1, command: '' },
        { pid: 8, ppid: 1, command: '' },
      ]);
    });
    assert.equal(
      readProcessStartTime(4_242_424),
      null,
      'outside the scope the process table answers again',
    );
  },
);

macosOnly(
  'a binding outside any scope binds nothing, and the daemon binding is explicit',
  async () => {
    const stub = { observe: () => found(), list: () => [] };
    bindDarwinIdentityObserver(stub);
    assert.equal(readProcessStartTime(4_242_424), null, 'outside a scope, nothing binds');
    bindDaemonIdentityObserver(stub);
    assert.equal(
      readProcessStartTime(4_242_424),
      `macos:${BIRTH}`,
      'the daemon binding answers for its lifetime',
    );
    bindDaemonIdentityObserver(undefined);
    assert.equal(readProcessStartTime(4_242_424), null, 'clearing the daemon binding falls back');
  },
);

macosOnly('the strict observation refuses every state outside the exact native set', async () => {
  for (const state of ['?', 'U', 'S?', 'Ss', 'RS']) {
    await runWithDarwinIdentityScope(async () => {
      bindDarwinIdentityObserver({
        observe: () => found({ state, command: '/repo/dist/src/daemon.js' }),
        list: () => [],
      });
      assert.deepEqual(
        readDarwinIdentity(8),
        { outcome: 'unanswered' },
        `state ${JSON.stringify(state)} is not a documented native state`,
      );
      assert.equal(
        readProcessCommand(8, `macos:${BIRTH}`),
        null,
        'an unproven state is never granted, never signaled',
      );
    });
  }
});
