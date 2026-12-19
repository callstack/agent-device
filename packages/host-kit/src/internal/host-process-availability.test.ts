import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';

const { mockRunCmd } = vi.hoisted(() => ({ mockRunCmd: vi.fn() }));

vi.mock('./exec.ts', async () => {
  const actual = await vi.importActual<typeof import('./exec.ts')>('./exec.ts');
  return { ...actual, runCmd: mockRunCmd };
});

import {
  describeProcessIdentityReadUnavailable,
  isProcessIdentityReadRefusal,
  readProcessIdentityReadAvailability,
} from './host-process-availability.ts';

const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;

/** The spawn-failure shape exec.ts raises: an AppError whose cause carries the host's errno. */
function spawnFailure(code: string): AppError {
  return new AppError(
    'COMMAND_FAILED',
    'Failed to run /bin/ps',
    { cmd: '/bin/ps', args: ['-p', '4242'] },
    Object.assign(new Error(`spawn /bin/ps ${code}`), { code }),
  );
}

function psInstalledAt(binPs: readonly string[]): void {
  vi.spyOn(fs, 'accessSync').mockImplementation((candidate) => {
    if (!binPs.includes(String(candidate))) throw new Error(`ENOENT: ${String(candidate)}`);
  });
}

beforeEach(() => {
  mockRunCmd.mockReset();
  // Pin the tool the probe runs, so the evidence names it on every host.
  psInstalledAt(['/bin/ps']);
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
});

test('a read that ran is available, whether or not it found the pid', async () => {
  // exit 1 with no rows is the process table answering "no such pid", not a refused read.
  mockRunCmd.mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), { available: true });
  mockRunCmd.mockResolvedValue({
    stdout: '4242 Ss Mon Aug 10 20:00:00 2026\n',
    stderr: '',
    exitCode: 0,
  });
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), { available: true });
});

test('a refused read is denied evidence with the errno and the tool', async () => {
  mockRunCmd.mockRejectedValue(spawnFailure('EPERM'));
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), {
    available: false,
    unavailable: {
      reason: 'process-identity-read-denied',
      tool: '/bin/ps',
      errno: 'EPERM',
    },
  });
  mockRunCmd.mockRejectedValue(spawnFailure('EACCES'));
  const denied = await readProcessIdentityReadAvailability(4242);
  assert.equal(denied.available, false);
  assert.equal(!denied.available && denied.unavailable.errno, 'EACCES');
});

test('a missing process-table tool is its own typed outcome', async () => {
  // exec.ts wraps an ENOENT spawn as TOOL_MISSING with the errno on the cause.
  mockRunCmd.mockRejectedValue(
    new AppError(
      'TOOL_MISSING',
      '/bin/ps not found in PATH',
      { cmd: '/bin/ps' },
      Object.assign(new Error('spawn /bin/ps ENOENT'), { code: 'ENOENT' }),
    ),
  );
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), {
    available: false,
    unavailable: {
      reason: 'process-identity-tool-missing',
      tool: '/bin/ps',
      errno: 'ENOENT',
    },
  });
});

test('exec own deadline is a timeout, carrying no invented errno', async () => {
  mockRunCmd.mockRejectedValue(
    new AppError('COMMAND_FAILED', '/bin/ps timed out after 1000ms', {
      cmd: '/bin/ps',
      timeoutMs: 1_000,
    }),
  );
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), {
    available: false,
    unavailable: { reason: 'process-identity-read-timeout', tool: '/bin/ps' },
  });
});

test('any other errno is a failure the caller can quote', async () => {
  mockRunCmd.mockRejectedValue(spawnFailure('EBUSY'));
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), {
    available: false,
    unavailable: {
      reason: 'process-identity-read-failed',
      tool: '/bin/ps',
      errno: 'EBUSY',
    },
  });
});

test('a pid the reads would reject never reaches the tool', async () => {
  for (const pid of [0, -1, 1.5, Number.NaN]) {
    assert.deepEqual(await readProcessIdentityReadAvailability(pid), { available: true });
  }
  assert.equal(mockRunCmd.mock.calls.length, 0);
});

test('the Windows probe names the CIM tool it refused', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'win32' });
  mockRunCmd.mockRejectedValue(
    new AppError(
      'COMMAND_FAILED',
      'Failed to run powershell.exe',
      { cmd: 'powershell.exe', args: [] },
      Object.assign(new Error('spawn powershell.exe EPERM'), { code: 'EPERM' }),
    ),
  );
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), {
    available: false,
    unavailable: {
      reason: 'process-identity-read-denied',
      tool: 'powershell.exe',
      errno: 'EPERM',
    },
  });
  mockRunCmd.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
  assert.deepEqual(await readProcessIdentityReadAvailability(4242), { available: true });
});

test('only a host refusal counts as a refusal for the disclosure gates', () => {
  const tool = '/bin/ps';
  assert.equal(
    isProcessIdentityReadRefusal({ reason: 'process-identity-read-denied', tool, errno: 'EPERM' }),
    true,
  );
  assert.equal(
    isProcessIdentityReadRefusal({ reason: 'process-identity-tool-missing', tool, errno: 'ENOENT' }),
    true,
  );
  // A read that ran and failed, or ran out of time, stays ordinary unknown evidence.
  assert.equal(
    isProcessIdentityReadRefusal({ reason: 'process-identity-read-timeout', tool }),
    false,
  );
  assert.equal(
    isProcessIdentityReadRefusal({
      reason: 'process-identity-read-failed',
      tool,
      errno: 'EBUSY',
    }),
    false,
  );
});

test('the one-line rendering names the reason, the errno and the tool', () => {
  assert.equal(
    describeProcessIdentityReadUnavailable({
      reason: 'process-identity-read-denied',
      tool: '/bin/ps',
      errno: 'EPERM',
    }),
    'process-identity-read-denied (EPERM from /bin/ps)',
  );
  assert.equal(
    describeProcessIdentityReadUnavailable({
      reason: 'process-identity-read-timeout',
      tool: '/bin/ps',
    }),
    'process-identity-read-timeout (/bin/ps)',
  );
});