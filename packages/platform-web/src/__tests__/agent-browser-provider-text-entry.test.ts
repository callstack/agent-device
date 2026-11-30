import assert from 'node:assert/strict';
import { test } from 'vitest';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import { bindTestCommandHost } from '@agent-device/test-kit';
import {
  agentBrowserJsonResult,
  managedAgentBrowserCliArgs,
  withManagedAgentBrowserProvider,
} from './test-utils.ts';

bindTestCommandHost();

test('ref fill sends a literal double dash after the backend separator', async () => {
  const expectedCommand = ['fill', '@e3', '--', '--'];
  let batchInput: unknown;
  await withManagedAgentBrowserProvider({ session: 'text-entry' }, async (provider) => {
    await withCommandExecutorOverride(
      async (_command, args, options) => {
        assert.deepEqual(managedAgentBrowserCliArgs(args).slice(0, 1), ['batch']);
        assert.equal(managedAgentBrowserCliArgs(args).includes('--'), false);
        batchInput = JSON.parse(String(options.stdin ?? 'null'));
        return agentBrowserJsonResult([{ command: expectedCommand, success: true }]);
      },
      async () => {
        if (!provider.fillRef) throw new Error('ref fill is unavailable');
        await provider.fillRef('@e3', '--');
      },
    );
  });
  assert.deepEqual(batchInput, [expectedCommand]);
});
