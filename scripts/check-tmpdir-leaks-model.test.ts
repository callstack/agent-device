import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findLeakedRunDirectories,
  pruneAbandonedRunDirectories,
  runDirectoryNameOf,
  sweepUnsharedRunDirectories,
  TEST_RUN_TMP_ROOT,
} from './check-tmpdir-leaks-model.ts';

const NONE: ReadonlySet<string> = new Set();

// The checkout-local sweep refuses a checkout under a shared directory such as /tmp, so its cases stand in the
// repository's ignored .tmp/, whose ancestry is this user's.
const REPOSITORY_TMP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.tmp');

function withTrustedScratchRoot(fn: (root: string) => void): void {
  fs.mkdirSync(REPOSITORY_TMP, { recursive: true });
  const root = fs.mkdtempSync(path.join(REPOSITORY_TMP, 'check-tmpdir-leaks-model-test-'));
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function withScratchRoot(fn: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-tmpdir-leaks-model-test-'));
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a directory owned by a still-running process is not reported as a leak', () => {
  withScratchRoot((root) => {
    fs.mkdirSync(path.join(root, 'agent-device-test-run-4242-abcdef'));
    const leaks = findLeakedRunDirectories(root, {
      isAlive: (pid) => pid === 4242,
      consumers: NONE,
    });
    assert.deepEqual(leaks, []);
  });
});

test('a directory whose owning process has exited is reported as a leak', () => {
  withScratchRoot((root) => {
    fs.mkdirSync(path.join(root, 'agent-device-test-run-4242-abcdef'));
    const leaks = findLeakedRunDirectories(root, { isAlive: () => false, consumers: NONE });
    assert.deepEqual(leaks, ['agent-device-test-run-4242-abcdef']);
  });
});

test('a concurrent run from another worktree does not fail the check for this one', () => {
  withScratchRoot((root) => {
    // Simulates two worktrees running vitest at once: pid 1111 (this
    // invocation, still alive) and pid 2222 (a different worktree's
    // in-progress run, also alive).
    fs.mkdirSync(path.join(root, 'agent-device-test-run-1111-aaaaaa'));
    fs.mkdirSync(path.join(root, 'agent-device-test-run-2222-bbbbbb'));
    const alivePids = new Set([1111, 2222]);
    const leaks = findLeakedRunDirectories(root, {
      isAlive: (pid) => alivePids.has(pid),
      consumers: NONE,
    });
    assert.deepEqual(leaks, []);
  });
});

test('a mix of active and abandoned directories reports only the abandoned one', () => {
  withScratchRoot((root) => {
    fs.mkdirSync(path.join(root, 'agent-device-test-run-1111-aaaaaa')); // alive
    fs.mkdirSync(path.join(root, 'agent-device-test-run-3333-cccccc')); // exited
    const leaks = findLeakedRunDirectories(root, {
      isAlive: (pid) => pid === 1111,
      consumers: NONE,
    });
    assert.deepEqual(leaks, ['agent-device-test-run-3333-cccccc']);
  });
});

test('a directory with no parseable pid is conservatively reported as a leak', () => {
  withScratchRoot((root) => {
    fs.mkdirSync(path.join(root, 'agent-device-test-run-not-a-pid'));
    const leaks = findLeakedRunDirectories(root, { isAlive: () => true, consumers: NONE });
    assert.deepEqual(leaks, ['agent-device-test-run-not-a-pid']);
  });
});

test('non-matching directories and files are ignored', () => {
  withScratchRoot((root) => {
    fs.mkdirSync(path.join(root, 'unrelated-directory'));
    fs.writeFileSync(path.join(root, 'agent-device-test-run-4242-loose-file'), '');
    const leaks = findLeakedRunDirectories(root, { isAlive: () => false, consumers: NONE });
    assert.deepEqual(leaks, []);
  });
});

test('pruning removes only abandoned directories and returns their names', () => {
  withScratchRoot((root) => {
    fs.mkdirSync(path.join(root, 'agent-device-test-run-1111-aaaaaa')); // alive
    fs.mkdirSync(path.join(root, 'agent-device-test-run-3333-cccccc', 'nested'), {
      recursive: true,
    }); // exited, non-empty
    fs.mkdirSync(path.join(root, 'agent-device-test-run-not-a-pid')); // no owner
    fs.mkdirSync(path.join(root, 'unrelated-directory'));
    const pruned = pruneAbandonedRunDirectories(root, {
      isAlive: (pid) => pid === 1111,
      consumers: NONE,
    });
    assert.deepEqual(pruned.sort(), [
      'agent-device-test-run-3333-cccccc',
      'agent-device-test-run-not-a-pid',
    ]);
    assert.deepEqual(fs.readdirSync(root).sort(), [
      'agent-device-test-run-1111-aaaaaa',
      'unrelated-directory',
    ]);
    // Once pruned, the post-run check has nothing historical left to report.
    assert.deepEqual(
      findLeakedRunDirectories(root, { isAlive: (pid) => pid === 1111, consumers: NONE }),
      [],
    );
  });
});

test('pruning nothing is a no-op that reports nothing', () => {
  withScratchRoot((root) => {
    fs.mkdirSync(path.join(root, 'agent-device-test-run-1111-aaaaaa'));
    assert.deepEqual(
      pruneAbandonedRunDirectories(root, { isAlive: () => true, consumers: NONE }),
      [],
    );
    assert.deepEqual(fs.readdirSync(root), ['agent-device-test-run-1111-aaaaaa']);
  });
});

test('a directory whose owner is dead but which some live process still holds as TMPDIR is not a leak', () => {
  withScratchRoot((root) => {
    // The motivating case: the wrapper/vitest owner was SIGKILLed, its node --test chain or
    // forked workers (or a daemon a test spawned) are still running with TMPDIR inside the
    // directory. Nobody may prune it until the last of them exits.
    fs.mkdirSync(path.join(root, 'agent-device-test-run-4242-orphaned'));
    fs.mkdirSync(path.join(root, 'agent-device-test-run-5555-finished'));
    const consumers = new Set(['agent-device-test-run-4242-orphaned']);
    assert.deepEqual(findLeakedRunDirectories(root, { isAlive: () => false, consumers }), [
      'agent-device-test-run-5555-finished',
    ]);
    assert.deepEqual(pruneAbandonedRunDirectories(root, { isAlive: () => false, consumers }), [
      'agent-device-test-run-5555-finished',
    ]);
    assert.deepEqual(fs.readdirSync(root), ['agent-device-test-run-4242-orphaned']);
    // Once the consumers are gone it is an ordinary abandoned directory.
    assert.deepEqual(
      pruneAbandonedRunDirectories(root, { isAlive: () => false, consumers: NONE }),
      ['agent-device-test-run-4242-orphaned'],
    );
    assert.deepEqual(fs.readdirSync(root), []);
  });
});

test('a consumer is identified by the run directory its TMPDIR sits inside, at any depth', () => {
  const run = path.join(TEST_RUN_TMP_ROOT, 'agent-device-test-run-123-abc');
  assert.equal(runDirectoryNameOf(run), 'agent-device-test-run-123-abc');
  assert.equal(
    runDirectoryNameOf(path.join(run, 'nested', 'deeper')),
    'agent-device-test-run-123-abc',
  );
  assert.equal(runDirectoryNameOf(path.join(TEST_RUN_TMP_ROOT, 'other-123-abc')), undefined);
  assert.equal(
    runDirectoryNameOf(path.resolve(TEST_RUN_TMP_ROOT, '..', 'agent-device-test-run-1-a')),
    undefined,
  );
});

test('the checkout-local sweep prunes a dead run and keeps a name with no pid', () => {
  withTrustedScratchRoot((scratch) => {
    const root = path.join(scratch, 'unshared');
    fs.mkdirSync(path.join(root, 'agent-device-test-run-3333-cccccc'), { recursive: true });
    fs.mkdirSync(path.join(root, 'agent-device-test-run-not-a-pid'));

    const sweep = sweepUnsharedRunDirectories(scratch, root, {
      isAlive: () => false,
      consumers: NONE,
    });

    assert.deepEqual(sweep, { swept: true, pruned: ['agent-device-test-run-3333-cccccc'] });
    assert.deepEqual(fs.readdirSync(root), ['agent-device-test-run-not-a-pid']);
  });
});

test('the checkout-local sweep skips a root that is a link, and touches nothing it names', () => {
  withTrustedScratchRoot((scratch) => {
    const target = path.join(scratch, 'target');
    fs.mkdirSync(path.join(target, 'agent-device-test-run-3333-cccccc'), { recursive: true });
    fs.chmodSync(target, 0o755);
    const root = path.join(scratch, 'unshared');
    fs.symlinkSync(target, root);

    const sweep = sweepUnsharedRunDirectories(scratch, root, {
      isAlive: () => false,
      consumers: NONE,
    });

    assert.equal(sweep.swept, false);
    assert.deepEqual(fs.readdirSync(target), ['agent-device-test-run-3333-cccccc']);
    assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  });
});

test('the checkout-local sweep skips a root another user owns', () => {
  withTrustedScratchRoot((scratch) => {
    const root = path.join(scratch, 'unshared');
    fs.mkdirSync(path.join(root, 'agent-device-test-run-3333-cccccc'), {
      recursive: true,
      mode: 0o700,
    });
    const realLstat = fs.lstatSync.bind(fs);
    // Only the id moves: an unprivileged test cannot chown, so the owner is reported, not changed.
    mock.method(fs, 'lstatSync', (name: fs.PathLike, ...rest: never[]) => {
      const stats = realLstat(name, ...rest);
      return String(name) === root && stats
        ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
            uid: (process.getuid?.() ?? 0) + 1,
          })
        : stats;
    });
    try {
      const sweep = sweepUnsharedRunDirectories(scratch, root, {
        isAlive: () => false,
        consumers: NONE,
      });
      assert.equal(sweep.swept, false);
    } finally {
      mock.restoreAll();
    }
    assert.deepEqual(fs.readdirSync(root), ['agent-device-test-run-3333-cccccc']);
  });
});

test('the checkout-local sweep skips a root below a group-writable level', () => {
  withTrustedScratchRoot((scratch) => {
    const shared = path.join(scratch, '.tmp');
    const root = path.join(shared, 'unshared');
    fs.mkdirSync(path.join(root, 'agent-device-test-run-3333-cccccc'), {
      recursive: true,
      mode: 0o700,
    });
    fs.chmodSync(shared, 0o770);

    const sweep = sweepUnsharedRunDirectories(scratch, root, {
      isAlive: () => false,
      consumers: NONE,
    });

    assert.equal(sweep.swept, false);
    assert.deepEqual(fs.readdirSync(root), ['agent-device-test-run-3333-cccccc']);
  });
});

test('the checkout-local sweep skips a checkout below a group-writable ancestor', () => {
  withTrustedScratchRoot((scratch) => {
    const shared = path.join(scratch, 'shared');
    const checkout = path.join(shared, 'checkout');
    const root = path.join(checkout, '.tmp', 'unshared');
    fs.mkdirSync(path.join(root, 'agent-device-test-run-3333-cccccc'), {
      recursive: true,
      mode: 0o700,
    });
    fs.chmodSync(shared, 0o770);

    const sweep = sweepUnsharedRunDirectories(checkout, root, {
      isAlive: () => false,
      consumers: NONE,
    });

    assert.equal(sweep.swept, false);
    assert.deepEqual(fs.readdirSync(root), ['agent-device-test-run-3333-cccccc']);
  });
});

test('the checkout-local sweep skips a root outside the checkout', () => {
  withTrustedScratchRoot((scratch) => {
    const checkout = path.join(scratch, 'checkout');
    const root = path.join(scratch, 'elsewhere', 'unshared');
    fs.mkdirSync(checkout, { mode: 0o700 });
    fs.mkdirSync(path.join(root, 'agent-device-test-run-3333-cccccc'), {
      recursive: true,
      mode: 0o700,
    });

    const sweep = sweepUnsharedRunDirectories(checkout, root, {
      isAlive: () => false,
      consumers: NONE,
    });

    assert.equal(sweep.swept, false);
    assert.deepEqual(fs.readdirSync(root), ['agent-device-test-run-3333-cccccc']);
  });
});
