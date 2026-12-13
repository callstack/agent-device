import { expect, test } from 'vitest';
import { androidRuntimeHost, bindOrdinary } from '../runtime.fixtures.ts';
import { createAndroidPlatformRuntime } from '../runtime.ts';

test('apksim binds only native capabilities without probing adb or the recorder', async () => {
  const runtime = createAndroidPlatformRuntime(
    androidRuntimeHost({
      androidTools: {
        probeClipboardShellSupport: async () => {
          throw new Error('adb');
        },
      },
      screenRecording: undefined,
    }),
  );
  const device = { platform: 'android', kind: 'simulator', id: 'apksim:lab', name: 'lab' } as const;
  const facts = await runtime.inspectFacts(device);
  const binding = await bindOrdinary(runtime, device);
  expect(binding.facts).toEqual(facts);
  const admitted = Object.entries(facts.operations)
    .filter(([, fact]) => fact.available)
    .map(([key]) => key)
    .sort();
  expect(Object.keys(binding.operations).sort()).toEqual(admitted);
  expect(facts.operations.screenRecordingStart.available).toBe(false);
  expect(facts.operations.keyboardStatus.available).toBe(true);
  expect(facts.operations.keyboardDismiss.available).toBe(true);
  expect(facts.operations.keyboardEnter.available).toBe(true);
  expect(facts.operations.setSetting).toMatchObject({
    subjects: { appearance: { available: true }, location: { available: true } },
  });
  await expect(
    binding.operations.resolveOpenTarget?.({ target: 'dev.example', surface: 'app' }),
  ).resolves.toEqual({ appBundleId: 'dev.example' });
  await binding[Symbol.asyncDispose]();
  await runtime.shutdown();
});
