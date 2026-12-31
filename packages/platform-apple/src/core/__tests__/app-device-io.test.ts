import assert from 'node:assert/strict';
import { AppError } from '@agent-device/kernel/errors';
import { expect, test, vi } from 'vitest';
import { withAppleRunnerProvider } from '@agent-device/apple-runner';
import { IOS_SIMULATOR, TVOS_SIMULATOR } from '@agent-device/test-kit';
import {
  recordingRunnerProvider,
  type RecordedRunnerCall,
} from '../../__tests__/recording-runner-provider.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../tool-provider.ts';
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
      writeIosClipboardText(device, text, { signal }),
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

test('native-only clipboard writes use stdin, preserve byte length and never retry an uncertain write', async () => {
  const policy = await import('../../simulator-native-only.ts');
  const input = await import('../../simulator-input/contact.ts');
  const simctl = await import('../simctl-execution.ts');
  const signal = new AbortController().signal;
  const native = vi.spyOn(policy, 'isNativeOnlyIosSimulator').mockReturnValue(true);
  const writer = vi.spyOn(input, 'resolveSimulatorInput').mockResolvedValue({
    binary: '/tmp/input',
    toolchain: { key: 'test', developerDir: '/xcode' },
  });
  const run = vi
    .spyOn(simctl, 'runSimctlForDevice')
    .mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  try {
    for (const text of ['Café 🎉\n', '']) {
      await writeIosClipboardText(IOS_SIMULATOR, text, { signal });
      assert.deepEqual(run.mock.lastCall, [
        IOS_SIMULATOR,
        ['spawn', IOS_SIMULATOR.id, '/tmp/input', 'pasteboard', String(Buffer.byteLength(text))],
        {
          stdin: text,
          envOverrides: { DEVELOPER_DIR: '/xcode' },
          timeoutMs: 5000,
          allowFailure: true,
          signal,
        },
      ]);
    }
    writer.mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'build failed'));
    await expect(writeIosClipboardText(IOS_SIMULATOR, 'build', { signal })).rejects.toMatchObject({
      details: { dispatched: 'no' },
    });
    assert.equal(run.mock.calls.length, 2);
    run.mockRejectedValueOnce(new AppError('TOOL_MISSING', 'xcrun missing'));
    await expect(writeIosClipboardText(IOS_SIMULATOR, 'spawn', { signal })).rejects.toMatchObject({
      details: { dispatched: 'no' },
    });
    run.mockClear();
    run.mockResolvedValueOnce({ exitCode: 2, stdout: '', stderr: '' });
    await expect(
      writeIosClipboardText(IOS_SIMULATOR, 'uncertain', { signal }),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { dispatched: 'unknown' },
    });
    assert.equal(run.mock.calls.length, 1);
  } finally {
    run.mockRestore();
    writer.mockRestore();
    native.mockRestore();
  }
});
