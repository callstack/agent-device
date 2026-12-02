import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { bindTestCommandHost, installFakeManagedAgentBrowser } from '@agent-device/test-kit';
import { createOwnedProcessRecordStore } from '@agent-device/host-kit/process';
import { cleanupManagedAgentBrowserOrphans } from '../agent-browser-lifecycle.ts';
import { getManagedAgentBrowserStatus } from '../agent-browser-tool.ts';
import { mkdtempForTestSync } from './test-utils.ts';

bindTestCommandHost();

test('startup reaps stale confined browser records while retaining local browser sessions', async () => {
  const stateDir = mkdtempForTestSync('agent-device-confined-recovery-');
  try {
    installFakeManagedAgentBrowser(stateDir);
    const status = getManagedAgentBrowserStatus({
      stateDir,
      host: { env: process.env, cwd: process.cwd() },
    });
    const store = createOwnedProcessRecordStore({
      stateDir,
      sessionsDir: path.join(stateDir, 'sessions'),
      resolveSessionDir: (id) => path.join(stateDir, 'sessions', id),
    });
    const local = {
      pid: 2_147_483_646,
      command: 'local',
      startTime: 'old',
      purpose: 'verified-managed-web-browser',
    };
    const confined = {
      pid: 2_147_483_647,
      command: 'confined',
      startTime: 'old',
      purpose: 'verified-confined-web-browser:old-runtime',
    };
    store.replace({ kind: 'daemon' }, [local, confined]);
    const result = await cleanupManagedAgentBrowserOrphans(status, 'daemon-startup', {
      env: process.env,
      openWebSessionNames: ['local-web'],
      ownedProcessRecords: store,
    });
    assert.equal(result.skipped?.reason, 'open-web-session');
    assert.deepEqual(store.read()[0]?.records, [local]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
