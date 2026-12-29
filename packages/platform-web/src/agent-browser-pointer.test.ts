import { bindTestCommandHost } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  agentBrowserBatchResult,
  agentBrowserJsonResult,
  withManagedAgentBrowserProvider,
} from './__tests__/test-utils.ts';
import { withCommandExecutorOverride, type ExecResult } from '@agent-device/host-kit/command';
import { AppError } from '@agent-device/kernel/errors';

bindTestCommandHost();

test('agent-browser provider sends no pointer input to a point outside the window', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const sent: string[] = [];
    // Runs the provider's own window check against a 640x480 window, the way `--bail` would.
    const executor = async (
      _cmd: string,
      args: readonly string[],
      options: { stdin?: string | Buffer },
    ): Promise<ExecResult> => {
      assert.deepEqual(args.slice(1, 3), ['batch', '--bail']);
      const [check, ...input] = JSON.parse(String(options.stdin)) as string[][];
      try {
        new Function('window', check![1]!)({ innerWidth: 640, innerHeight: 480 });
      } catch (error) {
        return agentBrowserJsonResult(
          [{ command: check, success: false, result: null, error: String(error) }],
          1,
        );
      }
      sent.push(input[0]!.join(' '));
      return agentBrowserJsonResult(
        [check, ...input].map((command) => ({ command, success: true, result: {} })),
      );
    };
    await withCommandExecutorOverride(executor, async () => {
      await provider.click(0, 0);
      await provider.click(639, 479);
      for (const attempt of [
        () => provider.click(20, 3100),
        () => provider.click(640, 10),
        () => provider.click(20, -1),
        () => provider.hover!(20, 480),
        () => provider.fill(20, 3100, 'Ada'),
      ]) {
        await assert.rejects(attempt, (error: unknown) => {
          assert.ok(error instanceof AppError);
          assert.equal(error.details?.reason, 'window-check-failed');
          assert.equal(error.details?.dispatched, 'no');
          assert.match(String(error.details?.agentBrowserError), /outside the 640x480 window/);
          return true;
        });
      }
    });
    assert.deepEqual(sent, ['mouse move 0 0', 'mouse move 639 479']);
  });
});

test('agent-browser provider uses the element handle only after the window check refused', async () => {
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    const calls: string[] = [];
    const executor = async (
      _cmd: string,
      args: readonly string[],
      options: { stdin?: string | Buffer },
    ): Promise<ExecResult> => {
      const [command, ref] = args.slice(1);
      if (command !== 'batch') {
        calls.push(`${command} ${ref}`);
        return agentBrowserJsonResult({ success: true, data: {} });
      }
      const inside = !String(options.stdin).includes('3100');
      calls.push(inside ? 'pressed' : 'refused');
      return agentBrowserBatchResult(options.stdin, inside ? undefined : 'eval');
    };
    await withCommandExecutorOverride(executor, async () => {
      await provider.click(20, 30, 'e1');
      await provider.click(20, 3100, 'e2');
      await provider.hover!(20, 3100, 'e3');
    });
    assert.deepEqual(calls, ['pressed', 'refused', 'click @e2', 'refused', 'hover @e3']);
  });
});
