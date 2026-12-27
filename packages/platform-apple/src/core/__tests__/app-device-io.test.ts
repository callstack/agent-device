import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { withAppleRunnerProvider, type AppleRunnerProvider } from '@agent-device/apple-runner';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { IOS_SIMULATOR, TVOS_SIMULATOR } from '@agent-device/test-kit';
import {
  recordingRunnerProvider,
  type RecordedRunnerCall,
} from '../../__tests__/recording-runner-provider.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../tool-provider.ts';
import { IOS_TEST_DEVICE } from './apple-core-stub-helpers.ts';
import { writeIosClipboardText } from '../app-device-io.ts';

vi.mock('../simulator.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../simulator.ts')>()),
  ensureBootedSimulator: async () => {},
}));

async function writeThroughBothRoutes(
  device: typeof IOS_SIMULATOR,
  text: string,
  signal = new AbortController().signal,
) {
  const runnerCalls: RecordedRunnerCall[] = [];
  const toolCalls: Array<{ args: string[]; stdin: unknown; signal: unknown }> = [];
  const tools = createLocalAppleToolProvider({
    runCommand: async (_cmd, args, options) => {
      toolCalls.push({ args, stdin: options?.stdin, signal: options?.signal });
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  await withAppleToolProvider(tools, () =>
    withAppleRunnerProvider(recordingRunnerProvider(runnerCalls), { deviceId: device.id }, () =>
      writeIosClipboardText(device, text, { env: {}, runnerOptions: { signal } }),
    ),
  );
  return { runnerCommands: runnerCalls.map(({ command }) => command), toolCalls };
}

test('an iOS simulator clipboard write is the runner setting the pasteboard, not simctl', async () => {
  const { runnerCommands, toolCalls } = await writeThroughBothRoutes(IOS_SIMULATOR, 'code 246810');
  assert.equal(runnerCommands.length, 1);
  assert.equal(runnerCommands[0]?.command, 'pasteboardWrite');
  assert.equal(runnerCommands[0]?.text, 'code 246810');
  assert.deepEqual(toolCalls, []);
});

test('a tvOS simulator, whose runner has no pasteboard, writes through simctl pbcopy', async () => {
  const signal = new AbortController().signal;
  const { runnerCommands, toolCalls } = await writeThroughBothRoutes(
    TVOS_SIMULATOR,
    'code 246810',
    signal,
  );
  assert.deepEqual(runnerCommands, []);
  assert.equal(toolCalls.length, 1);
  assert.deepEqual(toolCalls[0]?.args.slice(-2), ['pbcopy', TVOS_SIMULATOR.id]);
  assert.equal(toolCalls[0]?.stdin, 'code 246810');
  assert.equal(toolCalls[0]?.signal, signal);
});

/** A device whose pasteboard accepts the runner's write only once `refusals` writes were refused. */
async function writeToPhysicalDevice(
  refusals: number,
  overrides: Partial<DeviceInfo> = {},
  { appBundleId = 'com.example.app', restoreFails = false, sessionless = false } = {},
) {
  const steps: string[] = [];
  const tools = createLocalAppleToolProvider({
    devicectl: {
      run: async (args) => {
        steps.push(`launch ${args.at(-1)}`);
        const exitCode = restoreFails && args.at(-1) === appBundleId ? 1 : 0;
        return { exitCode, stdout: '', stderr: '' };
      },
    },
  });
  const runner: AppleRunnerProvider = {
    ...recordingRunnerProvider([]),
    runCommand: async (_device, command) => {
      steps.push(`${command.command} ${command.text}`);
      if (steps.filter((step) => step.startsWith('pasteboardWrite')).length > refusals) return {};
      throw new AppError('COMMAND_FAILED', 'refused', {
        runnerErrorCode: 'PASTEBOARD_WRITE_REFUSED',
      });
    },
  };
  const device = { ...IOS_TEST_DEVICE, ...overrides };
  const error = await withAppleToolProvider(tools, () =>
    withAppleRunnerProvider(runner, { deviceId: device.id }, () =>
      writeIosClipboardText(device, 'héllo', {
        env: { AGENT_DEVICE_IOS_BUNDLE_ID: 'com.example.runner' },
        ...(sessionless ? {} : { appBundleId }),
      }).then(
        () => undefined,
        (error: unknown) => error,
      ),
    ),
  );
  return { steps, error };
}

const RUNNER_LAUNCH = 'launch com.example.runner.uitests.xctrunner';

test.each(['ios', 'ipados'] as const)(
  'a physical %s device refusing a background write gets it from the runner in front, then its app back',
  async (appleOs) => {
    const { steps, error } = await writeToPhysicalDevice(1, { appleOs });
    assert.equal(error, undefined);
    assert.deepEqual(steps, [
      'pasteboardWrite héllo',
      RUNNER_LAUNCH,
      'pasteboardWrite héllo',
      'launch com.example.app',
    ]);
  },
);

test('a physical device that accepts the first write keeps its app in front', async () => {
  const { steps, error } = await writeToPhysicalDevice(0);
  assert.equal(error, undefined);
  assert.deepEqual(steps, ['pasteboardWrite héllo']);
});

test('a runner still coming to the front is retried before the app comes back', async () => {
  const { steps, error } = await writeToPhysicalDevice(2);
  assert.equal(error, undefined);
  assert.equal(steps.filter((step) => step.startsWith('pasteboardWrite')).length, 3);
  assert.equal(steps.at(-1), 'launch com.example.app');
});

test.each([false, true])(
  'a write refused every time reports the refusal, with a failed return to the app: %s',
  async (restoreFails) => {
    const { steps, error } = await writeToPhysicalDevice(Infinity, {}, { restoreFails });
    assert.ok(error instanceof AppError);
    assert.equal(error.details?.runnerErrorCode, 'PASTEBOARD_WRITE_REFUSED');
    assert.equal(error.details?.foregroundWarning !== undefined, restoreFails);
    assert.equal(steps.at(-1), 'launch com.example.app');
  },
);

test('a write that lands but cannot return to the app reports the failed launch', async () => {
  const { error } = await writeToPhysicalDevice(1, {}, { restoreFails: true });
  assert.ok(error instanceof AppError);
  assert.equal(error.details?.runnerErrorCode, undefined);
});

test('a write without a session leaves the runner in front', async () => {
  const { steps, error } = await writeToPhysicalDevice(1, {}, { sessionless: true });
  assert.equal(error, undefined);
  assert.deepEqual(steps, ['pasteboardWrite héllo', RUNNER_LAUNCH, 'pasteboardWrite héllo']);
});

test('an XCTest-only device reports the refusal, since nothing can bring its runner forward', async () => {
  const { steps, error } = await writeToPhysicalDevice(1, { iosPhysicalDeviceBackend: 'xctest' });
  assert.ok(error instanceof AppError);
  assert.equal(error.details?.runnerErrorCode, 'PASTEBOARD_WRITE_REFUSED');
  assert.deepEqual(steps, ['pasteboardWrite héllo']);
});

test.each(['tvos', 'visionos'] as const)(
  'a physical %s device refuses the clipboard write before any route runs',
  async (appleOs) => {
    const device = { ...IOS_TEST_DEVICE, appleOs };
    await assert.rejects(writeThroughBothRoutes(device, 'code'), { code: 'UNSUPPORTED_OPERATION' });
  },
);
