import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import * as diagnostics from './diagnostics.ts';
import { currentGuardPidNamespace, procStatusProvesOwnPidNamespace } from './owner-identity.ts';
import { acquireProcessLock, tryAcquireProcessLock, withProcessGuardSync } from './process-lock.ts';
import {
  currentProcessOwner,
  listReclaimSiblings,
  stampDirectoryAbandoned,
} from './process-lock.fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempForTestSync('agent-device-process-lock-guard-');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// A guard records its holder, so a holder that died inside its guarded step does not leave every
// later contender busy until a person removes the file.
const DEAD_GUARD_HOLDER = {
  pid: 999_999_999,
  pidNamespace: currentGuardPidNamespace(),
  startTime: null,
  token: '00000000-0000-4000-8000-000000000001',
};

test('a guard whose recorded holder is dead is reclaimed and the lock acquired', async () => {
  const lockDirPath = path.join(tmpDir, 'orphaned-guard.lock');
  const mutexPath = path.join(tmpDir, 'orphaned-guard.reclaim.lock');
  fs.writeFileSync(mutexPath, JSON.stringify(DEAD_GUARD_HOLDER));
  const diagnosticSpy = vi.spyOn(diagnostics, 'emitDiagnostic');
  try {
    const release = await acquireProcessLock({
      lockDirPath,
      owner: currentProcessOwner(),
      timeoutMs: 200,
      pollMs: 1,
    });
    assert.equal(fs.existsSync(path.join(lockDirPath, 'owner.json')), true);
    assert.deepEqual(
      diagnosticSpy.mock.calls
        .map(([event]) => event)
        .filter((event) => event.phase === 'process_lock_guard_reclaimed')
        .map((event) => event.data?.holderPid),
      [DEAD_GUARD_HOLDER.pid],
    );
    await release();
  } finally {
    diagnosticSpy.mockRestore();
  }
  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test('a synchronous attempt reclaims a dead holder guard too', async () => {
  const lockDirPath = path.join(tmpDir, 'orphaned-guard-sync.lock');
  fs.writeFileSync(
    path.join(tmpDir, 'orphaned-guard-sync.reclaim.lock'),
    JSON.stringify(DEAD_GUARD_HOLDER),
  );
  const attempt = tryAcquireProcessLock({ lockDirPath, owner: currentProcessOwner() });
  assert.equal(attempt.status, 'acquired');
  if (attempt.status === 'acquired') await attempt.acquisition.release();
  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test('a long-standing guard whose holder pid now has another start time is reclaimed', async () => {
  const lockDirPath = path.join(tmpDir, 'reused-guard.lock');
  const mutexPath = path.join(tmpDir, 'reused-guard.reclaim.lock');
  const reusedHolder = {
    ...DEAD_GUARD_HOLDER,
    pid: process.ppid,
    startTime:
      process.platform === 'linux'
        ? 'linux:00000000-0000-0000-0000-000000000000:0'
        : process.platform === 'win32'
          ? '000000000000000000000'
          : 'posix:1000',
  };
  fs.writeFileSync(mutexPath, JSON.stringify(reusedHolder));
  stampDirectoryAbandoned(mutexPath);
  const release = await acquireProcessLock({
    lockDirPath,
    owner: currentProcessOwner(),
    timeoutMs: 2_000,
    pollMs: 1,
  });
  await release();
  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test('a guard held by a live process, or naming no holder, is never reclaimed', async () => {
  const live = { ...DEAD_GUARD_HOLDER, pid: process.ppid, startTime: null };
  for (const [name, contents] of [
    ['live-holder', JSON.stringify(live)],
    ['malformed-start-token', JSON.stringify({ ...live, startTime: 'posix:corrupt' })],
    ['unattributed', ''],
    ['bad-token', JSON.stringify({ ...DEAD_GUARD_HOLDER, token: '../escape' })],
  ] as const) {
    const lockDirPath = path.join(tmpDir, `${name}.lock`);
    const mutexPath = path.join(tmpDir, `${name}.reclaim.lock`);
    fs.writeFileSync(mutexPath, contents);
    stampDirectoryAbandoned(mutexPath);
    await assert.rejects(
      () =>
        acquireProcessLock({ lockDirPath, owner: currentProcessOwner(), timeoutMs: 30, pollMs: 1 }),
      /Timed out/,
    );
    assert.equal(fs.readFileSync(mutexPath, 'utf8'), contents, name);
  }
});

test('only one contender may reap a dead holder guard', async () => {
  const lockDirPath = path.join(tmpDir, 'reaped-by-another.lock');
  const mutexPath = path.join(tmpDir, 'reaped-by-another.reclaim.lock');
  fs.writeFileSync(mutexPath, JSON.stringify(DEAD_GUARD_HOLDER));
  // Another contender already holds the reap marker for this holder's token.
  fs.writeFileSync(`${mutexPath}.${DEAD_GUARD_HOLDER.token}.reap`, '');

  await assert.rejects(
    () =>
      acquireProcessLock({ lockDirPath, owner: currentProcessOwner(), timeoutMs: 30, pollMs: 1 }),
    /Timed out/,
  );
  assert.equal(fs.readFileSync(mutexPath, 'utf8'), JSON.stringify(DEAD_GUARD_HOLDER));
});

test.each(['ENOTSUP', 'EXDEV', 'EPERM', 'EISDIR'])(
  'a volume that refuses hard links with %s still takes the guard and honors a standing one',
  async (code) => {
    const lockDirPath = path.join(tmpDir, 'no-link.lock');
    const mutexPath = path.join(tmpDir, 'no-link.reclaim.lock');
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error(`${code}: link refused`), { code, syscall: 'link' });
    });
    try {
      fs.writeFileSync(mutexPath, 'standing');
      const refused = tryAcquireProcessLock({ lockDirPath, owner: currentProcessOwner() });
      assert.notEqual(refused.status, 'acquired');
      assert.equal(fs.readFileSync(mutexPath, 'utf8'), 'standing');
      fs.rmSync(mutexPath);

      const attempt = tryAcquireProcessLock({ lockDirPath, owner: currentProcessOwner() });
      assert.equal(attempt.status, 'acquired');
      if (attempt.status === 'acquired') await attempt.acquisition.release();
    } finally {
      vi.restoreAllMocks();
    }
    assert.deepEqual(listReclaimSiblings(tmpDir), []);
  },
);

test('a chmod EPERM while publishing the guard propagates instead of falling back to in-place create', () => {
  const lockDirPath = path.join(tmpDir, 'chmod-eperm.lock');
  const mutexPath = path.join(tmpDir, 'chmod-eperm.reclaim.lock');
  vi.spyOn(fs, 'chmodSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('EPERM: chmod refused'), { code: 'EPERM', syscall: 'chmod' });
  });
  try {
    assert.throws(
      () => tryAcquireProcessLock({ lockDirPath, owner: currentProcessOwner() }),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM' && error.syscall === 'chmod',
    );
  } finally {
    vi.restoreAllMocks();
  }
  assert.equal(fs.existsSync(mutexPath), false);
  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test('a guard this process takes names its holder and is never visible without one', async () => {
  const lockDirPath = path.join(tmpDir, 'named-guard.lock');
  const mutexPath = path.join(tmpDir, 'named-guard.reclaim.lock');
  // Whether the guard was already standing when its holder record was written: a holder that dies
  // at that moment leaves an empty guard no contender can attribute or reap.
  const written: { data: string; guardStanding: boolean }[] = [];
  const record = (data: unknown) => {
    if (typeof data === 'string' && data.includes('"token"')) {
      written.push({ data, guardStanding: fs.existsSync(mutexPath) });
    }
  };
  const realWrite = fs.writeSync;
  const realWriteFile = fs.writeFileSync;
  vi.spyOn(fs, 'writeSync').mockImplementation(((descriptor: number, data: string) => {
    record(data);
    return realWrite(descriptor, data);
  }) as typeof fs.writeSync);
  vi.spyOn(fs, 'writeFileSync').mockImplementation(((
    file: fs.PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
  ) => {
    record(data);
    return realWriteFile(file, data, options);
  }) as typeof fs.writeFileSync);
  let attempt: ReturnType<typeof tryAcquireProcessLock>;
  try {
    attempt = tryAcquireProcessLock({ lockDirPath, owner: currentProcessOwner() });
  } finally {
    vi.restoreAllMocks();
  }
  assert.equal(attempt.status, 'acquired');
  if (attempt.status === 'acquired') await attempt.acquisition.release();
  assert.equal(written.length, 1);
  assert.equal(written[0]!.guardStanding, false);
  const holder = JSON.parse(written[0]!.data) as { pid: number; token: string };
  assert.equal(holder.pid, process.pid);
  assert.match(holder.token, /^[0-9a-f-]{36}$/);
});

function guarded<Result>(step: () => Result): Result {
  return withProcessGuardSync(
    { lockDirPath: path.join(tmpDir, 'step.lock'), description: 'test step' },
    step,
  );
}

function holdStepGuard(pid: number): string {
  const guardPath = path.join(tmpDir, 'step.reclaim.lock');
  fs.writeFileSync(guardPath, JSON.stringify({ ...DEAD_GUARD_HOLDER, pid }));
  return guardPath;
}

test('a synchronous step holds the guard and gives it back when the step throws', () => {
  assert.deepEqual(
    guarded(() => listReclaimSiblings(tmpDir)),
    ['step.reclaim.lock'],
  );
  assert.throws(
    () =>
      guarded(() => {
        throw new Error('step failed');
      }),
    /step failed/,
  );
  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test('a synchronous step reclaims a dead holder guard', () => {
  holdStepGuard(DEAD_GUARD_HOLDER.pid);

  assert.equal(
    guarded(() => 'ran'),
    'ran',
  );
  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test('a synchronous step leaves a live holder its guard and times out', () => {
  const guardPath = holdStepGuard(process.pid);
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 10_000));
  const step = vi.fn();

  assert.throws(
    () => guarded(step),
    (error: { details?: { reason?: string } }) => error.details?.reason === 'process_lock_timeout',
  );
  assert.equal(step.mock.calls.length, 0);
  assert.equal(fs.existsSync(guardPath), true);
});

test('a synchronous step creates the directory its guard lives in', () => {
  const lockDirPath = path.join(tmpDir, 'fresh', 'state', 'step.lock');

  assert.equal(
    withProcessGuardSync({ lockDirPath, description: 'test step' }, () => 'ran'),
    'ran',
  );
  assert.deepEqual(listReclaimSiblings(path.dirname(lockDirPath)), []);
});

// A restarted container gives a new process the pid of the one that crashed inside its guarded step.
function writeGuardOfEarlierOwnerOfThisPid(guardPath: string): void {
  const startTime =
    process.platform === 'linux'
      ? 'linux:00000000-0000-0000-0000-000000000000:0'
      : process.platform === 'win32'
        ? '000000000000000000000'
        : 'posix:1000';
  fs.writeFileSync(
    guardPath,
    JSON.stringify({ ...DEAD_GUARD_HOLDER, pid: process.pid, startTime }),
  );
  stampDirectoryAbandoned(guardPath);
}

test('a synchronous step reclaims a guard an earlier owner of this pid left', () => {
  writeGuardOfEarlierOwnerOfThisPid(path.join(tmpDir, 'step.reclaim.lock'));

  assert.equal(
    guarded(() => 'ran'),
    'ran',
  );
  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test('an awaited lock reclaims a guard an earlier owner of this pid left', async () => {
  const lockDirPath = path.join(tmpDir, 'earlier-owner.lock');
  writeGuardOfEarlierOwnerOfThisPid(path.join(tmpDir, 'earlier-owner.reclaim.lock'));

  const release = await acquireProcessLock({
    lockDirPath,
    owner: currentProcessOwner(),
    timeoutMs: 200,
    pollMs: 1,
  });
  await release();

  assert.deepEqual(listReclaimSiblings(tmpDir), []);
});

test.skipIf(process.platform !== 'linux')(
  'a guard in another PID namespace survives both reclaim paths',
  async () => {
    const lockDirPath = path.join(tmpDir, 'other-namespace.lock');
    const mutexPath = path.join(tmpDir, 'other-namespace.reclaim.lock');
    const holder = JSON.stringify({
      ...DEAD_GUARD_HOLDER,
      pid: process.pid,
      startTime: 'linux:00000000-0000-0000-0000-000000000000:0',
      pidNamespace: '00000000-0000-0000-0000-000000000000:pid:[1]',
    });
    fs.writeFileSync(mutexPath, holder);
    stampDirectoryAbandoned(mutexPath);
    const owner = currentProcessOwner();
    assert.equal(tryAcquireProcessLock({ lockDirPath, owner }).status, 'busy');
    await assert.rejects(
      () => acquireProcessLock({ lockDirPath, owner, timeoutMs: 30, pollMs: 1 }),
      /Timed out/,
    );
    assert.equal(fs.readFileSync(mutexPath, 'utf8'), holder);
  },
);

// A container can see an ancestor's proc mount. There, `/proc/self` can still name this pid, but
// every other pid resolves in the ancestor namespace, so a holder's start time is someone else's.
test.skipIf(process.platform !== 'linux')(
  'a guard of this pid survives every reclaim path when proc is an ancestor mount',
  async () => {
    const lockDirPath = path.join(tmpDir, 'step.lock');
    const mutexPath = path.join(tmpDir, 'step.reclaim.lock');
    writeGuardOfEarlierOwnerOfThisPid(mutexPath);
    const holder = fs.readFileSync(mutexPath, 'utf8');
    const owner = currentProcessOwner();
    const { readFileSync } = fs;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target, options) =>
      String(target) === '/proc/self/status'
        ? `Name:\tnode\nNSpid:\t${process.pid}\t${process.pid}\n`
        : readFileSync(target, options)) as typeof fs.readFileSync);

    assert.equal(tryAcquireProcessLock({ lockDirPath, owner }).status, 'busy');
    await assert.rejects(
      () => acquireProcessLock({ lockDirPath, owner, timeoutMs: 30, pollMs: 1 }),
      /Timed out/,
    );
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 10_000));
    assert.throws(
      () => guarded(() => 'ran'),
      (error: { details?: { reason?: string } }) =>
        error.details?.reason === 'process_lock_timeout',
    );
    assert.equal(fs.readFileSync(mutexPath, 'utf8'), holder);
  },
);

test('only a single NSpid entry naming this pid proves the proc mount is our namespace', () => {
  const status = (nspid: string) => `Name:\tnode\nPid:\t42\nNSpid:${nspid}\nPPid:\t1\n`;
  assert.equal(procStatusProvesOwnPidNamespace(status('\t42'), 42), true);
  assert.equal(procStatusProvesOwnPidNamespace(status('\t42\t42'), 42), false);
  assert.equal(procStatusProvesOwnPidNamespace(status('\t9000\t42'), 42), false);
  assert.equal(procStatusProvesOwnPidNamespace(status('\t43'), 42), false);
  assert.equal(procStatusProvesOwnPidNamespace('Name:\tnode\nPid:\t42\n', 42), false);
});
