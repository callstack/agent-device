import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';

// Only the process-killing adapter is replaced: lease discovery, the lease lock, lease release and the
// runner host binding all run for real, so a cleanup that read another cleanup's host would list the
// wrong lease root and leave its own lease behind.
vi.mock('@agent-device/apple-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent-device/apple-runner')>()),
  runnerLeaseCleanupAdapter: {
    cleanupRunnerProcessTree: async () => {},
    cleanupRunnerXcodebuildProcesses: async () => {},
    cleanupTempFile: () => {},
    confirmRunnerTermination: async () => true,
    enableIosSimulatorAppAccessibility: async () => {},
  },
}));

import { createDaemonOwnerCleanup } from './platform-runtime-daemon-owner-cleanup.ts';

function leaseRootWithLeaseFor(ownerPid: number): {
  host: { env: NodeJS.ProcessEnv; cwd: string };
  leasePath: string;
} {
  const root = mkdtempForTestSync('agent-device-owner-cleanup-');
  const deviceId = `device-${ownerPid}`;
  const leasePath = path.join(root, `${deviceId}.json`);
  fs.writeFileSync(
    leasePath,
    JSON.stringify({
      schemaVersion: 1,
      deviceId,
      ownerToken: `token-${ownerPid}`,
      ownerPid,
      ownerStartTime: `start-${ownerPid}`,
      sessionId: `session-${ownerPid}`,
      port: 9000,
      xctestrunPath: path.join(root, 'runner.xctestrun'),
      jsonPath: path.join(root, 'runner.json'),
      createdAtMs: Date.now(),
    }),
  );
  return {
    host: { env: { ...process.env, AGENT_DEVICE_IOS_RUNNER_LEASE_DIR: root }, cwd: root },
    leasePath,
  };
}

test('overlapping cleanups each release the leases under their own host', async () => {
  const first = leaseRootWithLeaseFor(41_001);
  const second = leaseRootWithLeaseFor(41_002);

  await Promise.all([
    createDaemonOwnerCleanup(first.host).cleanup({ pid: 41_001, startTime: 'start-41001' }),
    createDaemonOwnerCleanup(second.host).cleanup({ pid: 41_002, startTime: 'start-41002' }),
  ]);

  expect(fs.existsSync(first.leasePath)).toBe(false);
  expect(fs.existsSync(second.leasePath)).toBe(false);
});
