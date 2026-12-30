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
test('unprepared sessions fail before synthesis or audio output', async () => {
  await withFakeAppleTool(
    () => '',
    async ({ calls }) => {
      await expect(
        injectMicrophone(
          IOS_TEST_SIMULATOR,
          { text: 'hello', appBundleId: 'org.example.unprepared' },
          signal,
        ),
      ).rejects.toThrow('open --voice');
      expect(calls).toHaveLength(0);
    },
  );
});

test.each([{}, { text: 'hello', audioBase64: 'YWJj' }])(
  'rejects malformed microphone input %j before route lookup or tools',
  async (input: unknown) => {
    await withFakeAppleTool(
      () => '',
      async ({ calls }) => {
        await expect(
          injectMicrophone(
            IOS_TEST_SIMULATOR,
            input as Parameters<typeof injectMicrophone>[1],
            signal,
          ),
        ).rejects.toThrow('exactly one');
        expect(calls).toHaveLength(0);
      },
    );
  },
);
