import { expect, test, vi } from 'vitest';
import * as store from '@agent-device/plugins/store';
import {
  getReplayBackend,
  getReplayExecution,
} from '@agent-device/replay-port/replay-backend-registry';
import { mkdtempForTestSync } from '@agent-device/test-kit';

test.each([1, 2])(
  'test %i resolves concurrent replay requests from one fresh setup store',
  async () => {
    const home = process.env.AGENT_DEVICE_HOME;
    const discover = vi.spyOn(store, 'storePluginCandidates');
    try {
      vi.stubEnv('AGENT_DEVICE_HOME', mkdtempForTestSync('empty-replay-home-'));
      const [first, second, backend] = await Promise.all([
        getReplayExecution(),
        getReplayExecution(),
        getReplayBackend('maestro'),
      ]);
      expect(first).toBe(second);
      expect(backend.id).toBe('maestro');
      expect(discover).toHaveBeenCalledTimes(1);
      expect(discover.mock.calls[0]?.[0].AGENT_DEVICE_HOME).toBe(home);
    } finally {
      discover.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);
