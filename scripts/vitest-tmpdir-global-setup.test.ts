import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runCmd } from '@agent-device/host-kit/command';
import { TEST_RUN_TMP_PREFIX, TEST_RUN_TMP_ROOT } from './check-tmpdir-leaks-model.ts';

const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the configured Vitest lifecycle redirects worker TMPDIR and removes it, and its checkout-local directory, after the run', async () => {
  const probeName = `vitest-tmpdir-probe-${process.pid}-${Date.now()}.test.ts`;
  const probePath = path.join(REPOSITORY_ROOT, 'src', '__tests__', probeName);
  const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-tmpdir-lifecycle-test-'));
  const evidencePath = path.join(evidenceRoot, 'worker-tmpdir.txt');
  let workerTmpDir: string | undefined;
  let unsharedRunDir: string | undefined;

  fs.writeFileSync(
    probePath,
    `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';

test('worker inherits the run-owned temp directory', () => {
  const tmpdir = os.tmpdir();
  expect(path.dirname(tmpdir)).toBe(${JSON.stringify(TEST_RUN_TMP_ROOT)});
  expect(path.basename(tmpdir)).toMatch(new RegExp(${JSON.stringify(
    `^${TEST_RUN_TMP_PREFIX}\\d+-`,
  )}));
  expect(process.env.npm_config_registry).toBe('http://127.0.0.1:1');
  const unshared = process.env.AGENT_DEVICE_TEST_UNSHARED_DIR!;
  expect(fs.statSync(unshared).isDirectory()).toBe(true);
  fs.writeFileSync(process.env.AGENT_DEVICE_TEST_TMPDIR_EVIDENCE_PATH!, JSON.stringify({ tmpdir, unshared }));
});
`,
  );

  try {
    await runCmd(
      path.join(REPOSITORY_ROOT, 'node_modules', '.bin', 'vitest'),
      ['run', '--project', 'unit-core', probePath],
      {
        cwd: REPOSITORY_ROOT,
        env: {
          ...process.env,
          AGENT_DEVICE_TEST_TMPDIR_EVIDENCE_PATH: evidencePath,
        },
        timeoutMs: 30_000,
      },
    );

    ({ tmpdir: workerTmpDir, unshared: unsharedRunDir } = JSON.parse(
      fs.readFileSync(evidencePath, 'utf8'),
    ));
    assert.ok(workerTmpDir && unsharedRunDir);
    assert.equal(path.dirname(workerTmpDir), TEST_RUN_TMP_ROOT);
    assert.match(path.basename(workerTmpDir), new RegExp(`^${TEST_RUN_TMP_PREFIX}\\d+-`));
    assert.equal(
      fs.existsSync(workerTmpDir),
      false,
      'global teardown must remove the run directory',
    );
    assert.equal(path.basename(unsharedRunDir), path.basename(workerTmpDir));
    assert.equal(
      path.dirname(unsharedRunDir),
      path.join(REPOSITORY_ROOT, '.tmp', `unshared-test-dirs-${process.getuid?.() ?? 'user'}`),
    );
    assert.equal(
      fs.existsSync(unsharedRunDir),
      false,
      'global teardown must remove the checkout-local run directory',
    );
  } finally {
    if (workerTmpDir) fs.rmSync(workerTmpDir, { recursive: true, force: true });
    if (unsharedRunDir) fs.rmSync(unsharedRunDir, { recursive: true, force: true });
    fs.rmSync(probePath, { force: true });
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

// INT32_MAX exceeds every platform's pid range (Linux pid_max caps at 2^22,
// macOS at 99999), so kill(pid, 0) is ESRCH by construction — an owner that
// is dead and can never be reused mid-test, unlike a freshly exited child's pid.
const NEVER_A_PID = 2_147_483_647;

test('global setup prunes a run directory abandoned by an earlier killed run and keeps a live one', async () => {
  const stamp = crypto.randomUUID();
  const abandoned = path.join(
    TEST_RUN_TMP_ROOT,
    `${TEST_RUN_TMP_PREFIX}${NEVER_A_PID}-planted-${stamp}`,
  );
  // Owned by this test process, which is alive for the whole nested run: the
  // same shape as a concurrent run in another worktree, and must survive.
  const live = path.join(
    TEST_RUN_TMP_ROOT,
    `${TEST_RUN_TMP_PREFIX}${process.pid}-planted-${stamp}`,
  );
  const probeName = `vitest-tmpdir-prune-probe-${process.pid}-${stamp}.test.ts`;
  const probePath = path.join(REPOSITORY_ROOT, 'src', '__tests__', probeName);
  fs.mkdirSync(path.join(abandoned, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(abandoned, 'nested', 'leftover.txt'), 'from a killed run');
  fs.mkdirSync(live);
  fs.writeFileSync(
    probePath,
    `import { test } from 'vitest';

test('noop probe: the run itself is the subject', () => {});
`,
  );

  try {
    const result = await runCmd(
      path.join(REPOSITORY_ROOT, 'node_modules', '.bin', 'vitest'),
      ['run', '--project', 'unit-core', probePath],
      { cwd: REPOSITORY_ROOT, timeoutMs: 30_000 },
    );
    assert.equal(result.exitCode, 0, `probe run failed:\n${result.stdout}\n${result.stderr}`);
    assert.equal(fs.existsSync(abandoned), false, 'setup must prune the abandoned run directory');
    assert.equal(fs.existsSync(live), true, 'setup must never touch a live owner’s run directory');
  } finally {
    fs.rmSync(abandoned, { recursive: true, force: true });
    fs.rmSync(live, { recursive: true, force: true });
    fs.rmSync(probePath, { force: true });
  }
});

test('global teardown stops a detached child a test left running in the run directory', async () => {
  const stamp = crypto.randomUUID();
  const probeName = `vitest-tmpdir-reap-probe-${process.pid}-${stamp}.test.ts`;
  const probePath = path.join(REPOSITORY_ROOT, 'src', '__tests__', probeName);
  const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-tmpdir-reap-test-'));
  const evidencePath = path.join(evidenceRoot, 'child-pid.txt');
  fs.writeFileSync(
    probePath,
    `import fs from 'node:fs';
import { test } from 'vitest';
import { runCmdDetached } from '@agent-device/host-kit/command';

test('probe leaves a detached child running past its own worker', () => {
  const childPid = runCmdDetached(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  fs.writeFileSync(${JSON.stringify(evidencePath)}, String(childPid));
});
`,
  );
  let childPid: number | undefined;
  try {
    const result = await runCmd(
      path.join(REPOSITORY_ROOT, 'node_modules', '.bin', 'vitest'),
      ['run', '--project', 'unit-core', probePath],
      { cwd: REPOSITORY_ROOT, timeoutMs: 30_000 },
    );
    assert.equal(result.exitCode, 0, `probe run failed:\n${result.stdout}\n${result.stderr}`);
    childPid = Number(fs.readFileSync(evidencePath, 'utf8'));
    const deadline = Date.now() + 5_000;
    while (isAlive(childPid) && Date.now() < deadline) await setTimeout(100);
    assert.equal(isAlive(childPid), false, 'the leaked child outlived its run');
    assert.match(result.stderr, new RegExp(`\\[tmpdir\\] stopped [^]*\\n  ${childPid} `));
  } finally {
    if (childPid && isAlive(childPid)) process.kill(childPid, 'SIGKILL');
    fs.rmSync(probePath, { force: true });
    fs.rmSync(evidenceRoot, { recursive: true, force: true });
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('global teardown after a setup that failed part-way leaves that failure as the only one', async () => {
  // A fresh module instance stands for a setup that threw before it made the run directory.
  const { teardown } = (await import(
    `./vitest-tmpdir-global-setup.ts?partial-setup-${process.pid}`
  )) as typeof import('./vitest-tmpdir-global-setup.ts');
  const keys = [
    'TMPDIR',
    'AGENT_DEVICE_TEST_UNSHARED_DIR',
    'AGENT_DEVICE_TEST_UNSHARED_UNAVAILABLE',
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    await assert.doesNotReject(teardown());
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
