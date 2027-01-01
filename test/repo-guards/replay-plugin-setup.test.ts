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
    const originalHome = process.env.AGENT_DEVICE_HOME;
    const redirectedHome = mkdtempForTestSync('empty-replay-home-');
    const discover = vi.spyOn(store, 'storePluginCandidates');
    try {
      vi.stubEnv('AGENT_DEVICE_HOME', redirectedHome);
      const [first, second, backend] = await Promise.all([
        getReplayExecution(),
        getReplayExecution(),
        getReplayBackend('maestro'),
      ]);
      expect(first).toBe(second);
      expect(backend.id).toBe('maestro');
      expect(discover).toHaveBeenCalledTimes(1);
      const captured = discover.mock.calls[0]?.[0];
      expect(captured?.AGENT_DEVICE_HOME).not.toBe(redirectedHome);
      expect(captured?.AGENT_DEVICE_HOME).toBe(originalHome);
      expect(captured?.VITEST).toBe('true');
    } finally {
      discover.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);

test('a failed discovery rejects replay without failing teardown again', async () => {
  const failure = new Error('plugin discovery failed');
  const discover = vi.spyOn(store, 'storePluginCandidates').mockRejectedValueOnce(failure);
  try {
    await expect(getReplayExecution()).rejects.toBe(failure);
  } finally {
    discover.mockRestore();
  }
});
