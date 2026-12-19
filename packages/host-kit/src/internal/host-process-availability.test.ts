import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';

const { mockRunCmdSync } = vi.hoisted(() => ({ mockRunCmdSync: vi.fn() }));

// The synthetic host boundary: the process-table tool the reads run, answered or refused here.
vi.mock('./exec.ts', async () => {
  const actual = await vi.importActual<typeof import('./exec.ts')>('./exec.ts');
  return { ...actual, runCmdSync: mockRunCmdSync };
});

import {
  describeProcessIdentityReadUnavailable,
  isProcessIdentityReadRefusal,
  readProcessCommandEvidence,
  readProcessStartTimeEvidence,
} from './host-process-availability.ts';
import { isProcessZombie, readProcessCommand, readProcessStartTime } from './host-process.ts';
import { readCurrentOwnerIdentityEvidence } from './owner-identity.ts';
import { mockLinuxProcessStatAbsent } from './host-proc.fixtures.ts';

const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
const TOOL = '/bin/ps';

/** The spawn-failure shape exec.ts raises: an AppError whose cause carries the host's errno. */
function spawnFailure(code: string): AppError {
  return new AppError(
    'COMMAND_FAILED',
    `Failed to run ${TOOL}`,
    { cmd: TOOL, args: ['-p', '4242'] },
    Object.assign(new Error(`spawn ${TOOL} ${code}`), { code }),
  );
}

/** The lstart rendering the reads parse, as the table answers it in the pinned C locale. */
const LSTART_ROW = 'Mon Aug 10 20:00:00 2026';

beforeEach(() => {
  mockRunCmdSync.mockReset();
  mockLinuxProcessStatAbsent();
  // Pin the tool the reads run, so the evidence names it on every host.
  vi.spyOn(fs, 'accessSync').mockImplementation((candidate) => {
    if (String(candidate) !== TOOL) throw new Error(`ENOENT: ${String(candidate)}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
});

test('the refused read is named by the read itself, in exactly one launch', () => {
  mockRunCmdSync.mockImplementation(() => {
    throw spawnFailure('EPERM');
  });
  assert.deepEqual(readProcessStartTimeEvidence(4242), {
    startTime: null,
    unavailable: { reason: 'process-identity-read-denied', tool: TOOL, errno: 'EPERM' },
  });
  assert.equal(mockRunCmdSync.mock.calls.length, 1);
});

test('a table without the pid is unknown evidence, not a refusal', () => {
  // exit 1 with no rows is the process table answering "no such pid": the read ran.
  mockRunCmdSync.mockReturnValue({ stdout: '', stderr: '', exitCode: 1 });
  assert.deepEqual(readProcessStartTimeEvidence(4242), { startTime: null });
  assert.equal(mockRunCmdSync.mock.calls.length, 1);
});

test('exec own deadline stays a timeout, never a denial', () => {
  mockRunCmdSync.mockImplementation(() => {
    throw new AppError('COMMAND_FAILED', `${TOOL} timed out after 1000ms`, {
      cmd: TOOL,
      timeoutMs: 1_000,
    });
  });
  const evidence = readProcessStartTimeEvidence(4242);
  assert.deepEqual(evidence, {
    startTime: null,
    unavailable: { reason: 'process-identity-read-timeout', tool: TOOL },
  });
  assert.equal(evidence.unavailable && isProcessIdentityReadRefusal(evidence.unavailable), false);
});

test('a missing process-table tool is its own outcome', () => {
  // exec.ts wraps an ENOENT spawn as TOOL_MISSING with the errno on the cause.
  mockRunCmdSync.mockImplementation(() => {
    throw new AppError(
      'TOOL_MISSING',
      `${TOOL} not found in PATH`,
      { cmd: TOOL },
      Object.assign(new Error(`spawn ${TOOL} ENOENT`), { code: 'ENOENT' }),
    );
  });
  assert.deepEqual(readProcessStartTimeEvidence(4242), {
    startTime: null,
    unavailable: { reason: 'process-identity-tool-missing', tool: TOOL, errno: 'ENOENT' },
  });
});

test('any other errno is a failure the caller can quote', () => {
  mockRunCmdSync.mockImplementation(() => {
    throw spawnFailure('EBUSY');
  });
  assert.deepEqual(readProcessStartTimeEvidence(4242), {
    startTime: null,
    unavailable: { reason: 'process-identity-read-failed', tool: TOOL, errno: 'EBUSY' },
  });
});

test('a pid the reads reject launches nothing and claims no failure', () => {
  for (const pid of [0, -1, 1.5, Number.NaN]) {
    assert.deepEqual(readProcessStartTimeEvidence(pid), { startTime: null });
  }
  assert.equal(mockRunCmdSync.mock.calls.length, 0);
});

test('a readable start time carries no failure', () => {
  mockRunCmdSync.mockReturnValue({ stdout: `${LSTART_ROW}\n`, stderr: '', exitCode: 0 });
  const token = readProcessStartTimeEvidence(4242).startTime;
  assert.ok(token?.startsWith('posix:'));
  assert.equal(readProcessStartTimeEvidence(4242).unavailable, undefined);
});

test('the command evidence keeps the read order and names its own refusal', () => {
  // A refused start-check read ends the command read unread, where the plain read returns nothing.
  mockRunCmdSync.mockImplementation(() => {
    throw spawnFailure('EPERM');
  });
  assert.deepEqual(readProcessCommandEvidence(4242, 'posix:1'), {
    command: null,
    unavailable: { reason: 'process-identity-read-denied', tool: TOOL, errno: 'EPERM' },
  });
  assert.equal(mockRunCmdSync.mock.calls.length, 1);

  // A readable but different start time is a mismatch, not a refused read.
  mockRunCmdSync.mockReset();
  mockRunCmdSync.mockReturnValue({ stdout: `${LSTART_ROW}\n`, stderr: '', exitCode: 0 });
  assert.deepEqual(readProcessCommandEvidence(4242, 'posix:1'), { command: null });
  assert.equal(mockRunCmdSync.mock.calls.length, 1);

  // A matching start time reads the command, and a refusal there is the evidence.
  mockRunCmdSync.mockReset();
  const token = `posix:${Date.UTC(2026, 7, 10, 20, 0, 0)}`;
  mockRunCmdSync.mockImplementation((_cmd: string, args: string[]) => {
    if (args[3] === 'lstart=') return { stdout: `${LSTART_ROW}\n`, stderr: '', exitCode: 0 };
    throw spawnFailure('EPERM');
  });
  assert.deepEqual(readProcessCommandEvidence(4242, token), {
    command: null,
    unavailable: { reason: 'process-identity-read-denied', tool: TOOL, errno: 'EPERM' },
  });
  assert.equal(mockRunCmdSync.mock.calls.length, 2);
});

test('the plain reads keep their answers when the host refuses', () => {
  // The projections the existing consumers hold: a refused read stays null/false, unchanged.
  mockRunCmdSync.mockImplementation(() => {
    throw spawnFailure('EPERM');
  });
  assert.equal(readProcessStartTime(4242), null);
  assert.equal(readProcessCommand(4242, 'posix:1'), null);
  assert.equal(isProcessZombie(4242), false);
});

test('the Windows answer keeps no evidence channel', () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'win32' });
  mockRunCmdSync.mockImplementation(() => {
    throw spawnFailure('EPERM');
  });
  // One CIM query ran and failed; the evidence channel stays empty rather than guessing.
  assert.deepEqual(readProcessStartTimeEvidence(4242), { startTime: null });
  assert.deepEqual(readProcessCommandEvidence(4242, '202608102000000000000'), { command: null });
  assert.equal(mockRunCmdSync.mock.calls.length, 2);
});

test('the owner identity read carries its own failure in one launch', () => {
  mockRunCmdSync.mockImplementation(() => {
    throw spawnFailure('EPERM');
  });
  const identity = readCurrentOwnerIdentityEvidence();
  assert.equal(identity.pid, process.pid);
  assert.equal(identity.startTime, null);
  assert.deepEqual(identity.unavailable, {
    reason: 'process-identity-read-denied',
    tool: TOOL,
    errno: 'EPERM',
  });
  assert.equal(mockRunCmdSync.mock.calls.length, 1);
});

test('a remembered owner identity answers later reads without another launch', () => {
  mockRunCmdSync.mockReturnValue({ stdout: `${LSTART_ROW}\n`, stderr: '', exitCode: 0 });
  const first = readCurrentOwnerIdentityEvidence();
  assert.ok(first.startTime?.startsWith('posix:'));
  assert.equal(first.unavailable, undefined);
  mockRunCmdSync.mockReset();
  const second = readCurrentOwnerIdentityEvidence();
  assert.equal(second.startTime, first.startTime);
  assert.equal(mockRunCmdSync.mock.calls.length, 0);
});

test('only a host refusal counts as a refusal for the disclosure gates', () => {
  assert.equal(
    isProcessIdentityReadRefusal({
      reason: 'process-identity-read-denied',
      tool: TOOL,
      errno: 'EPERM',
    }),
    true,
  );
  assert.equal(
    isProcessIdentityReadRefusal({
      reason: 'process-identity-tool-missing',
      tool: TOOL,
      errno: 'ENOENT',
    }),
    true,
  );
  // A read that ran and failed, or ran out of time, stays ordinary unknown evidence.
  assert.equal(
    isProcessIdentityReadRefusal({ reason: 'process-identity-read-timeout', tool: TOOL }),
    false,
  );
  assert.equal(
    isProcessIdentityReadRefusal({
      reason: 'process-identity-read-failed',
      tool: TOOL,
      errno: 'EBUSY',
    }),
    false,
  );
});

test('the one-line rendering names the reason, the errno and the tool', () => {
  assert.equal(
    describeProcessIdentityReadUnavailable({
      reason: 'process-identity-read-denied',
      tool: TOOL,
      errno: 'EPERM',
    }),
    'process-identity-read-denied (EPERM from /bin/ps)',
  );
  assert.equal(
    describeProcessIdentityReadUnavailable({
      reason: 'process-identity-read-timeout',
      tool: TOOL,
    }),
    'process-identity-read-timeout (/bin/ps)',
  );
});
