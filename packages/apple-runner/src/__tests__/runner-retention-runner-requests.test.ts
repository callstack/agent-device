import { test, vi } from 'vitest';
import { assertProducedRunnerRequests } from '@agent-device/test-kit';
import type { RunnerCommand } from '../runner-contract.ts';
import { writeRunnerLease } from '../runner-lease.ts';
import { retainRunnerSession } from '../runner-retention.ts';
import { IOS_DEVICE } from './device-fixtures.ts';
import { makeRunnerLease, makeRunnerSession, runnerResponse } from './runner-session-fixtures.ts';
import { mkdtempForTestSync } from './tmp-dir.ts';

const sent = vi.hoisted((): RunnerCommand[] => []);

vi.mock('../runner-transport.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runner-transport.ts')>()),
  sendRunnerCommandOnce: async (_device: unknown, _endpoint: unknown, request: RunnerCommand) => {
    sent.push(request);
    return runnerResponse({});
  },
}));

test('keeping a physical runner sends exactly its runner-requests.json entry', async () => {
  vi.stubEnv('AGENT_DEVICE_IOS_RUNNER_LEASE_DIR', mkdtempForTestSync('agent-device-retention-'));
  const lease = makeRunnerLease({ deviceId: IOS_DEVICE.id });
  writeRunnerLease(lease);
  const session = makeRunnerSession({ device: IOS_DEVICE, lease });

  await retainRunnerSession(session, async () => {}, {
    AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS: '60000',
  });
  session.retention?.cancel();
  vi.unstubAllEnvs();

  assertProducedRunnerRequests(import.meta.filename, [
    ['ios-device.runner-retention.idle-stop', sent[0]],
  ]);
});
