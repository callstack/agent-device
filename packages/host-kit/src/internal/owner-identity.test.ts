import assert from 'node:assert/strict';
import fs from 'node:fs';

import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import {
  classifyOwnerLiveness,
  ownerIdentityDiffers,
  ownerIdentityMatches,
  readCurrentOwnerIdentity,
  readCurrentOwnerIdentityAsync,
  readCurrentOwnerIdentityEvidence,
  type OwnerIdentity,
} from './owner-identity.ts';
import {
  readProcessStartTime,
  readHostProcessIdentityObservations,
  readHostProcessIdentityObservationsAsync,
  readProcessIdentityFacts,
} from './host-process.ts';
import {
  bindDaemonIdentityObserver,
  bindDarwinIdentityObserver,
  runWithDarwinIdentityScope,
} from './darwin-identity.ts';
import { runCmdSync } from './exec.ts';
import type { DarwinIdentityObserver } from './host-process-types.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

// The unbound macOS read runs a real `ps`; these tests answer it from a script so the unbound
// answer stays deterministic on every host.
vi.mock('./exec.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exec.ts')>();
  return {
    ...actual,
    runCmdSync: vi.fn(actual.runCmdSync),
    runCmd: vi.fn(actual.runCmd),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

test('distinguishes dead and PID-reused owners', () => {
  assert.equal(
    classifyOwnerLiveness({ owner: { pid: 999_999_999, startTime: 'old-start' } }),
    'owner-process-dead',
  );
  // A proved reuse needs a recorded start time in the same provenanced format as the live read
  // but with a different value: the `linux:` token on Linux, the CIM stamp on Windows, the
  // `posix:` canonical token on macOS.
  const liveStartTime = readProcessStartTime(process.pid);
  const staleStartTime = liveStartTime?.startsWith('linux:')
    ? 'linux:other-boot:1'
    : liveStartTime !== null && /^\d{21}$/.test(liveStartTime)
      ? '000000000000000000000'
      : 'posix:1000';
  assert.equal(
    classifyOwnerLiveness({
      owner: {
        pid: process.pid,
        startTime: staleStartTime,
      },
    }),
    'owner-process-reused',
  );
});

test('distinguishes a gone state directory from permission and transient I/O failures', () => {
  const startTime = readProcessStartTime(process.pid);
  const missing = path.join(
    mkdtempForTestSync('agent-device-missing-owner'),
    `agent-device-missing-owner-${Date.now()}`,
  );
  assert.equal(
    classifyOwnerLiveness({ owner: { pid: process.pid, startTime }, stateDir: missing }),
    'owner-state-dir-gone',
  );

  vi.spyOn(fs, 'statSync').mockImplementation(() => {
    const error = new Error('permission denied') as NodeJS.ErrnoException;
    error.code = 'EACCES';
    throw error;
  });
  assert.equal(
    classifyOwnerLiveness({ owner: { pid: process.pid, startTime }, stateDir: '/protected' }),
    'unknown',
  );
});

test('proves two owners differ only when the evidence is there', () => {
  const differs = (left: OwnerIdentity, right: OwnerIdentity) => ownerIdentityDiffers(left, right);
  assert.equal(differs({ pid: 1, startTime: 'a' }, { pid: 2, startTime: 'a' }), true);
  // Two records in the same provenanced format with different values prove a reuse.
  assert.equal(
    differs(
      { pid: 1, startTime: 'posix:1763493000000' },
      { pid: 1, startTime: 'posix:1763493001000' },
    ),
    true,
  );
  // Two raw C-form renderings one second apart are unqualified: a legacy record never proves
  // a reuse, not even against another raw rendering.
  assert.equal(
    differs(
      { pid: 1, startTime: 'Mon Aug 10 20:00:00 2026' },
      { pid: 1, startTime: 'Mon Aug 10 20:00:01 2026' },
    ),
    false,
  );
  // Two legacy-format records are not comparable: neither rendering was read by this build, so
  // a difference between them proves nothing about the lifetime.
  assert.equal(differs({ pid: 1, startTime: 'a' }, { pid: 1, startTime: 'b' }), false);
  assert.equal(differs({ pid: 1, startTime: 'a' }, { pid: 1, startTime: 'a' }), false);
  assert.equal(
    differs(
      { pid: 1, startTime: 'Mon Aug 10 20:00:00 2026' },
      { pid: 1, startTime: 'linux:boot:1' },
    ),
    false,
  );
  // A legacy localized rendering beside a C-form read is unverified, never a proved reuse.
  assert.equal(
    differs(
      { pid: 1, startTime: 'mar. 10 août 20:00:00 2026' },
      { pid: 1, startTime: 'Mon Aug 10 20:00:00 2026' },
    ),
    false,
  );
  assert.equal(
    differs({ pid: 1, startTime: 'linux:boot:1' }, { pid: 1, startTime: 'linux:boot:2' }),
    true,
  );
  // An unreadable start time on either side leaves equal pids unproven, never
  // different — the inverse mistake would hand a held resource to a second owner.
  assert.equal(differs({ pid: 1, startTime: null }, { pid: 1, startTime: 'b' }), false);
  assert.equal(differs({ pid: 1, startTime: 'a' }, { pid: 1, startTime: null }), false);
  assert.equal(
    ownerIdentityMatches({ pid: 1, startTime: null }, { pid: 1, startTime: 'b' }),
    false,
  );
});

test.skipIf(process.platform !== 'linux')(
  'real Linux process reads share the kernel lifetime token',
  async () => {
    const token = readProcessStartTime(process.pid);
    assert.match(token ?? '', /^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d+$/);
    assert.equal(
      readHostProcessIdentityObservations([process.pid]).get(process.pid)?.startTime,
      token,
    );
    assert.equal(
      (await readHostProcessIdentityObservationsAsync([process.pid])).get(process.pid)?.startTime,
      token,
    );
    assert.equal((await readProcessIdentityFacts(process.pid)).startTime, token);
  },
);

const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
// The unbound macOS field read asks `ps -o lstart=`; this rendering is its pinned-locale answer.
const PS_ROW = {
  stdout: 'Sat Dec 20 08:24:36 2026',
  stderr: '',
  exitCode: 0,
};

function observerAnswering(birth: string): DarwinIdentityObserver {
  return {
    observe: (pid) => ({
      status: 'found',
      errno: '',
      state: 'S',
      birth,
      command: `/observed/${pid}`,
      commandOutcome: 'read',
      commandErrno: '',
    }),
    list: () => [],
  };
}

function pinDarwin(): void {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
}

test('a remembered answer never crosses a reader change', async () => {
  const ps = vi.mocked(runCmdSync);
  pinDarwin();
  try {
    // The wrong-cache ordering: an identity read before the plugin binds — the store sync's own
    // owner check — remembers the process-table answer under the unbound reader.
    ps.mockImplementation(() => PS_ROW);
    assert.match(readCurrentOwnerIdentity().startTime ?? '', /^posix:/);
    assert.match(readCurrentOwnerIdentityEvidence().startTime ?? '', /^posix:/);

    // Binding must not be defeated by the remembered answer: the same pid re-reads under the
    // bound reader, in the sync, evidence and async shapes alike.
    bindDaemonIdentityObserver(observerAnswering('1797717675:293870'));
    try {
      assert.equal(readCurrentOwnerIdentity().startTime, 'macos:1797717675:293870');
      assert.equal(readCurrentOwnerIdentityEvidence().startTime, 'macos:1797717675:293870');
      assert.equal((await readCurrentOwnerIdentityAsync()).startTime, 'macos:1797717675:293870');
      assert.equal(
        ps.mock.calls.length,
        1,
        'the bound reads answer from the observer, not the table',
      );
    } finally {
      bindDaemonIdentityObserver(undefined);
    }

    // And the bound answer must not leak back: the unbound reader asks the table again.
    assert.match(readCurrentOwnerIdentity().startTime ?? '', /^posix:/);
  } finally {
    bindDaemonIdentityObserver(undefined);
    Object.defineProperty(process, 'platform', HOST_PLATFORM);
  }
});

test('overlapping identity scopes keep their own answers', async () => {
  const ps = vi.mocked(runCmdSync);
  pinDarwin();
  try {
    await runWithDarwinIdentityScope(async () => {
      bindDarwinIdentityObserver(observerAnswering('1797717675:293870'));
      assert.equal(readCurrentOwnerIdentity().startTime, 'macos:1797717675:293870');
      await runWithDarwinIdentityScope(async () => {
        bindDarwinIdentityObserver(observerAnswering('1797717675:293871'));
        assert.equal(readCurrentOwnerIdentity().startTime, 'macos:1797717675:293871');
        assert.equal((await readCurrentOwnerIdentityAsync()).startTime, 'macos:1797717675:293871');
      });
      // The inner reader's answer died with its scope: the outer scope answers its own reader.
      assert.equal(readCurrentOwnerIdentity().startTime, 'macos:1797717675:293870');
      // A daemon binding must not leak into any invocation scope, even a nested one.
      bindDaemonIdentityObserver(observerAnswering('1797717675:293872'));
      await runWithDarwinIdentityScope(async () => {
        ps.mockImplementation(() => PS_ROW);
        assert.match(readCurrentOwnerIdentity().startTime ?? '', /^posix:/);
      });
      bindDaemonIdentityObserver(undefined);
    });
  } finally {
    bindDaemonIdentityObserver(undefined);
    Object.defineProperty(process, 'platform', HOST_PLATFORM);
  }
});

test('a reader bound before the first read serves that first read', () => {
  const ps = vi.mocked(runCmdSync);
  pinDarwin();
  try {
    // The daemon binds before its composition and its own identity record: the first read in the
    // process already answers from the bound reader.
    bindDaemonIdentityObserver(observerAnswering('1797717675:293873'));
    assert.equal(readCurrentOwnerIdentity().startTime, 'macos:1797717675:293873');
    assert.equal(readCurrentOwnerIdentityEvidence().startTime, 'macos:1797717675:293873');
    assert.equal(ps.mock.calls.length, 0, 'the first read never touched the process table');
    // Nothing serves a reader that is gone: the unbind sends the next read to the table.
    bindDaemonIdentityObserver(undefined);
    ps.mockImplementation(() => PS_ROW);
    assert.match(readCurrentOwnerIdentity().startTime ?? '', /^posix:/);
  } finally {
    bindDaemonIdentityObserver(undefined);
    Object.defineProperty(process, 'platform', HOST_PLATFORM);
  }
});
