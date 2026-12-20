import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, vi } from 'vitest';
import { runCmd, runCmdSync } from './exec.ts';
import { classifyProcessIdentityReadFailure } from './owner-identity.ts';
import {
  readDarwinIdentity,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessCommand,
  readProcessIdentityFacts,
  readProcessIdentities,
  readProcessStartTime,
} from './host-process.ts';

// The fallback runs real `ps` calls; these tests answer them from a script.
vi.mock('./exec.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exec.ts')>();
  return {
    ...actual,
    runCmdSync: vi.fn(actual.runCmdSync),
    runCmd: vi.fn(actual.runCmd),
  };
});

const macosOnly = process.platform === 'darwin' ? test : test.skip;

const LSTART = 'Sat Dec 20 08:24:36 2026';

macosOnly('the process-table fallback answers one validated row and fails closed', () => {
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

macosOnly('the async snapshots stay on the budgeted batch paths', async () => {
  const ps = vi.mocked(runCmdSync);
  ps.mockClear();
  const observations = await readHostProcessIdentityObservationsAsync([process.pid]);
  assert.equal(ps.mock.calls.length, 0, 'the async snapshot spawns no synchronous per-pid read');
  assert.ok(observations.get(process.pid)?.startTime, 'the batch path answered the pid');
  await readProcessIdentityFacts(process.pid);
  assert.equal(ps.mock.calls.length, 0, 'the facts read stays off the synchronous path');
});

macosOnly('the sync snapshot keeps one batched ps call for N pids', () => {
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

macosOnly('the process table answers the typed identity shape', async () => {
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
});
