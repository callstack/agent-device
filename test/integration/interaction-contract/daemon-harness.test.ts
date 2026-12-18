import { test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS } from '../provider-scenarios/test-timeouts.ts';
import { withIosContractDaemon } from './daemon-harness.ts';

// This case starts TWO complete in-process daemons over one shared claims directory, so it does
// twice the setup work of the sibling scenarios the shared budget was sized for. Both daemons stay
// up at the same time: the outer daemon's claim is what the inner one has to coexist with.
test(
  'independent contract daemons can use their own fake simulator with the same ID',
  async () => {
    const inheritedClaimsDir = process.env.AGENT_DEVICE_CLAIMS_DIR;
    process.env.AGENT_DEVICE_CLAIMS_DIR = mkdtempForTestSync('shared-contract-claims-');
    try {
      await withIosContractDaemon([], async () => {
        await withIosContractDaemon([], async () => {});
      });
    } finally {
      if (inheritedClaimsDir === undefined) delete process.env.AGENT_DEVICE_CLAIMS_DIR;
      else process.env.AGENT_DEVICE_CLAIMS_DIR = inheritedClaimsDir;
    }
  },
  PARALLEL_PROVIDER_SCENARIO_TIMEOUT_MS,
);
