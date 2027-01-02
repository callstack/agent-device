import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { bindTestCommandHost } from '@agent-device/test-kit';
import { IOS_TEST_SIMULATOR } from '../core/__tests__/apple-core-stub-helpers.ts';
import { captureSimulatorScreenshotWithFallback } from '../core/screenshot.ts';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import { withFakeAppleTool } from '../__tests__/fake-apple-tool.ts';
import { withNormalizedSimulatorStatusBar } from '../core/screenshot-status-bar.ts';
import { createFakeStatusBarSimctl } from '../core/__tests__/fake-status-bar-simctl.ts';
import { simulatorDisplay } from './runtime.ts';

bindTestCommandHost();

function fixture(single: boolean, resolvesSingle = false) {
  const events: string[] = [];
  const controller = new AbortController();
  const read = vi.fn(async () => ({
    png: Buffer.from('one frame'),
    displayRotation: 'landscape-right' as const,
  }));
  const options = {
    env: process.env,
    runnerOptions: { signal: controller.signal },
    deps: {
      ensureBooted: async () => {
        events.push('boot');
      },
      isKnownSinglePanel: () => single,
      resolveCaptureTarget: async () => {
        events.push('table');
        single ||= resolvesSingle;
        return { displayRotation: 'portrait' as const };
      },
      captureWithRetry: async () => {
        events.push('simctl');
      },
      normalizeDensity: async () => {
        events.push('normalize');
      },
      withNormalizedStatusBar: async <T>(_: unknown, capture: () => Promise<T>) => await capture(),
    },
  };
  return { events, controller, read, options };
}

test('the first single-panel capture uses its new verdict, the second makes no inventory call', async () => {
  const dir = await mkdtempForTest('simulator-display-route-');
  const file = path.join(dir, 'out.png');
  const { events, read, options } = fixture(false, true);
  try {
    await simulatorDisplay.run(read, async () => {
      for (let i = 0; i < 2; i++) {
        const facts = await captureSimulatorScreenshotWithFallback(
          IOS_TEST_SIMULATOR,
          file,
          options,
        );
        assert.deepEqual(facts, {
          displayRotation: 'landscape-right',
          simulatorPixelsPerPoint: 1,
          simulatorCaptureSource: 'display',
        });
      }
    });
    assert.equal((await readFile(file)).toString(), 'one frame');
    assert.deepEqual(events, ['boot', 'table', 'boot']);
    assert.equal(read.mock.calls.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([
  ['unresolved or multiple integrated panels', false, {}],
  ['screen mask', true, { screenMask: 'black' }],
  ['status-bar normalization', true, { normalizeStatusBar: true }],
] as const)('%s bypasses the display', async (_, single, flags) => {
  const { events, read, options } = fixture(single);
  const facts = await simulatorDisplay.run(read, () =>
    captureSimulatorScreenshotWithFallback(IOS_TEST_SIMULATOR, '', { ...options, ...flags }),
  );
  assert.deepEqual(facts, {
    displayRotation: 'portrait',
    simulatorPixelsPerPoint: 1,
    simulatorCaptureSource: 'simctl',
  });
  assert.equal(read.mock.calls.length, 0);
  assert.deepEqual(events, ['boot', 'table', 'simctl', 'normalize']);
});

test('an immediate display read waits for this simulator to repaint its restored bar', async () => {
  const dir = await mkdtempForTest('simulator-display-repaint-');
  const device = { ...IOS_TEST_SIMULATOR, id: 'restore' };
  const statusBar = createFakeStatusBarSimctl(device.id, {});
  const { read, options } = fixture(true);
  vi.useFakeTimers();
  try {
    await withFakeAppleTool(statusBar.script, () =>
      withNormalizedSimulatorStatusBar(device, async () => {}),
    );
    await simulatorDisplay.run(read, async () => {
      const file = path.join(dir, 'frame.png');
      const pending = captureSimulatorScreenshotWithFallback(device, file, options);
      await captureSimulatorScreenshotWithFallback(
        IOS_TEST_SIMULATOR,
        path.join(dir, 'other.png'),
        options,
      );
      await vi.advanceTimersByTimeAsync(16);
      assert.equal(read.mock.calls.length, 1);
      await vi.advanceTimersByTimeAsync(34);
      await pending;
      await captureSimulatorScreenshotWithFallback(device, file, options);
      assert.equal(read.mock.calls.length, 3);
    });
  } finally {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a display miss retains the standard capture and its own rotation', async () => {
  const { events, options } = fixture(true);
  const facts = await simulatorDisplay.run(
    async () => {
      events.push('miss');
      return undefined;
    },
    () => captureSimulatorScreenshotWithFallback(IOS_TEST_SIMULATOR, '', options),
  );
  assert.deepEqual(events, ['boot', 'miss', 'table', 'simctl', 'normalize']);
  assert.deepEqual(facts, {
    displayRotation: 'portrait',
    simulatorPixelsPerPoint: 1,
    simulatorCaptureSource: 'simctl',
  });
});

test('cancellation after a frame and a failed destination write are terminal', async () => {
  const dir = await mkdtempForTest('simulator-display-refusal-');
  const file = path.join(dir, 'out.png');
  const { read, controller, events, options } = fixture(true);
  try {
    await assert.rejects(
      simulatorDisplay.run(read, () =>
        captureSimulatorScreenshotWithFallback(IOS_TEST_SIMULATOR, dir, options),
      ),
      (error: unknown) => {
        assert(error instanceof AppError);
        assert.equal(error.code, 'COMMAND_FAILED');
        return (
          error.cause instanceof Error && 'code' in error.cause && error.cause.code === 'EISDIR'
        );
      },
    );
    await assert.rejects(
      simulatorDisplay.run(
        async () => {
          controller.abort();
          return await read();
        },
        () => captureSimulatorScreenshotWithFallback(IOS_TEST_SIMULATOR, file, options),
      ),
      { name: 'AbortError' },
    );
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.deepEqual(events, ['boot', 'boot']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
