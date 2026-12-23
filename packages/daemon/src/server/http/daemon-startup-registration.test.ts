import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { tryAcquireDaemonRegistration } from '@agent-device/daemon-contracts/daemon-registration-owner';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import type { DaemonStartupPhase } from '@agent-device/daemon-contracts/daemon-startup-phases';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { createStartupRollback } from './server-shutdown.ts';
import {
  acquireDaemonStartupRegistration,
  daemonRegistrationRefusalHint,
} from './daemon-startup-registration.ts';

function startupFixture() {
  const stateDir = mkdtempForTestSync('agent-device-startup-reclaim-guard-');
  const paths = resolveDaemonPaths(stateDir);
  const reported: DaemonStartupPhase[] = [];
  const acquire = () =>
    acquireDaemonStartupRegistration({
      paths,
      rollback: createStartupRollback(),
      progress: { report: (phase) => reported.push(phase), close() {} },
      requireProcessIdentity: false,
    });
  return { stateDir, paths, reported, acquire, guard: path.join(stateDir, 'daemon.reclaim.lock') };
}

async function refusalDetails(refused: Promise<unknown>): Promise<Record<string, unknown>> {
  let details: Record<string, unknown> = {};
  await assert.rejects(refused, (error: { details?: Record<string, unknown> }) => {
    details = error.details ?? {};
    return true;
  });
  assert.equal(details.reason, 'daemon_registration_refused');
  assert.equal(details.status, 'busy');
  return details;
}

test('a registration refused by an empty reclaim guard names it, and tells the launcher', async () => {
  const { stateDir, reported, acquire, guard } = startupFixture();
  fs.writeFileSync(guard, '');

  const hint = String((await refusalDetails(acquire())).hint);
  assert.ok(hint.includes(`standing daemon.reclaim.lock in ${stateDir}`));
  assert.match(hint, /stop every/i);
  assert.match(hint, /remove/i);
  assert.deepEqual(reported, ['guard-refused']);
});

test('a refusal by a live owner that then starts its release never names the guard', async () => {
  const { paths, reported, acquire, guard } = startupFixture();
  assert.equal((await tryAcquireDaemonRegistration(paths)).status, 'acquired');

  // The attempt runs before the first await, so these writes land after it and before its report.
  const refused = acquire();
  fs.rmSync(paths.lockPath, { recursive: true });
  fs.writeFileSync(guard, '');

  assert.equal((await refusalDetails(refused)).hint, undefined);
  assert.deepEqual(reported, []);
});

test('only a busy registration refusal can supply a daemon startup hint', () => {
  const refusal = { reason: 'daemon_registration_refused', status: 'busy' };
  const hint = 'Remove the guard after stopping all users.';
  assert.equal(daemonRegistrationRefusalHint({ ...refusal, hint }), hint);
  assert.equal(daemonRegistrationRefusalHint(refusal), undefined);
  assert.equal(daemonRegistrationRefusalHint({ ...refusal, status: 'unproven', hint }), undefined);
  assert.equal(
    daemonRegistrationRefusalHint({ reason: 'process_lock_guard_release_failed', hint }),
    undefined,
  );
});
