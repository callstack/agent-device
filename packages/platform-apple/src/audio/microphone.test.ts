import { expect, test } from 'vitest';
import { withFakeAppleTool } from '../__tests__/fake-apple-tool.ts';
import {
  MACOS_TEST_DEVICE,
  IOS_TEST_SIMULATOR,
  IOS_TEST_DEVICE,
  TVOS_TEST_SIMULATOR,
} from '../core/__tests__/apple-core-stub-helpers.ts';
import { injectMicrophone, microphoneFact } from './microphone.ts';

const signal = new AbortController().signal;
test('only local iOS simulators qualify', () => {
  expect(microphoneFact(IOS_TEST_SIMULATOR).available).toBe(process.platform === 'darwin');
  for (const target of [IOS_TEST_DEVICE, TVOS_TEST_SIMULATOR, MACOS_TEST_DEVICE])
    expect(microphoneFact(target).available).toBe(false);
});

test.each([
  [{}, 'mic play'],
  [{ path: ' ' }, 'mic play'],
  [{ path: 'hello.aiff', appBundleId: 'org.example.unprepared' }, 'open --voice'],
] as const)('rejects %j before audio conversion', async (input, message) => {
  await withFakeAppleTool(
    () => '',
    async ({ calls }) => {
      await expect(
        injectMicrophone(
          IOS_TEST_SIMULATOR,
          input as Parameters<typeof injectMicrophone>[1],
          signal,
        ),
      ).rejects.toThrow(message);
      expect(calls).toHaveLength(0);
    },
  );
});
