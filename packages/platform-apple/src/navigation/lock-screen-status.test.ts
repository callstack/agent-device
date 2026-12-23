import { bindTestCommandHost } from '@agent-device/test-kit';
import assert from 'node:assert/strict';
import { expect, test } from 'vitest';
import { assertRejectsAppError } from '../__tests__/app-error.ts';
import { IOS_SIMULATOR } from '../__tests__/device-fixtures.ts';
import { withFakeAppleTool } from '../__tests__/fake-apple-tool.ts';
import { readIosSimulatorLockScreenState } from './lock-screen-status.ts';

bindTestCommandHost();

const READ = ['simctl', 'spawn', 'sim-1', 'notifyutil', '-g', 'com.apple.springboard.lockstate'];

test.each([
  ['com.apple.springboard.lockstate 1\n', 'locked'],
  ['com.apple.springboard.lockstate 0\n', 'unlocked'],
] as const)('reads %j as %s with one notifyutil read', async (stdout, state) => {
  await withFakeAppleTool(
    () => stdout,
    async ({ calls, device }) => {
      expect(await readIosSimulatorLockScreenState(device, undefined)).toBe(state);
      assert.deepEqual(calls, [READ]);
    },
    { device: IOS_SIMULATOR },
  );
});

test.each(['', 'com.apple.springboard.lockstate\n', 'com.apple.springboard.lockstate yes\n'])(
  'refuses notifyutil output %j instead of reporting unlocked',
  async (stdout) => {
    await withFakeAppleTool(
      () => stdout,
      async ({ device }) => {
        await assertRejectsAppError(() => readIosSimulatorLockScreenState(device, undefined), {
          code: 'COMMAND_FAILED',
          message: /Unable to read the lock state/,
        });
      },
      { device: IOS_SIMULATOR },
    );
  },
);

test('fails when simctl cannot reach the simulator', async () => {
  await withFakeAppleTool(
    () => ({ exitCode: 149, stderr: 'Unable to lookup in current state: Shutdown' }),
    async ({ device }) => {
      await assertRejectsAppError(() => readIosSimulatorLockScreenState(device, undefined), {
        code: 'COMMAND_FAILED',
      });
    },
    { device: IOS_SIMULATOR },
  );
});
