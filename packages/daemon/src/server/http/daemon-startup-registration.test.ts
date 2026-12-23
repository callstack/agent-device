import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { createStartupRollback } from './server-shutdown.ts';
import { acquireDaemonStartupRegistration } from './daemon-startup-registration.ts';

test('startup refusal caused by an empty reclaim guard names daemon.reclaim.lock and ADR 0030 recovery', async () => {
  const stateDir = mkdtempForTestSync('agent-device-startup-reclaim-guard-');
  const paths = resolveDaemonPaths(stateDir);
  fs.writeFileSync(path.join(stateDir, 'daemon.reclaim.lock'), '');

  await assert.rejects(
    acquireDaemonStartupRegistration({
      paths,
      rollback: createStartupRollback(),
      requireProcessIdentity: false,
    }),
    (error: unknown) => {
      if (!(error instanceof AppError)) return false;
      assert.equal(error.details?.reason, 'daemon_registration_refused');
      assert.equal(error.details?.status, 'busy');
      const hint = String(error.details?.hint ?? '');
      assert.ok(hint.includes('daemon.reclaim.lock'));
      assert.ok(hint.includes(stateDir));
      assert.match(hint, /stop every/i);
      assert.match(hint, /remove/i);
      return true;
    },
  );
});
