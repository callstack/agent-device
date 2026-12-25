import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { IOS_DEVICE } from '../../__tests__/device-fixtures.ts';
import { mkdtempForTest } from '../../__tests__/tmp-dir.ts';
import {
  captureCoreDeviceScreenshot,
  shouldFallbackToRunnerForIosScreenshot,
} from '../physical-device-screenshot.ts';
import { createLocalAppleToolProvider, withAppleToolProvider } from '../tool-provider.ts';
import { AppError } from '@agent-device/kernel/errors';

const UNSUPPORTED_CAPTURE_STDERR_3002 =
  'ERROR: This device does not support “Capture Screenshot” because it does not support screenshot capture. (com.apple.dt.CoreDeviceError error 3002 (0xBBA))';

function extractJsonOutputPath(args: string[]): string {
  const index = args.indexOf('--json-output');
  assert.notEqual(index, -1, 'expected --json-output flag in devicectl args');
  const jsonPath = args[index + 1];
  assert.equal(typeof jsonPath, 'string');
  return jsonPath!;
}

test('captureCoreDeviceScreenshot invokes devicectl with capture-screenshot and --json-output, keeping exit 0 a success when JSON cannot be read', async () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];

  const facts = await withAppleToolProvider(
    createLocalAppleToolProvider({
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        // Do not write the JSON output file: a zero exit means the screenshot succeeded on disk.
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    }),
    async () =>
      await captureCoreDeviceScreenshot(IOS_DEVICE, '/tmp/out.png', {
        env: process.env,
        runRunnerCommand: async () => {
          throw new Error('devicectl capture should have succeeded without a runner fallback');
        },
      }),
  );

  assert.deepEqual(facts, { iosPhysicalCaptureBackend: 'coredevice' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.cmd, 'xcrun');
  assert.deepEqual(calls[0]!.args.slice(0, 9), [
    'devicectl',
    'device',
    'capture',
    'screenshot',
    '--device',
    IOS_DEVICE.id,
    '--destination',
    '/tmp/out.png',
    '--json-output',
  ]);
  assert.equal(calls[0]!.args.length, 10);
});

test('shouldFallbackToRunnerForIosScreenshot detects removed devicectl subcommand output without JSON', () => {
  const error = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: "error: Unknown option '--device'",
  });
  assert.equal(shouldFallbackToRunnerForIosScreenshot(error), true);
});

test('shouldFallbackToRunnerForIosScreenshot detects typed CoreDeviceError 1001 even without matching text', () => {
  const error = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: '',
  });
  assert.equal(
    shouldFallbackToRunnerForIosScreenshot(error, {
      domain: 'com.apple.dt.CoreDeviceError',
      code: 1001,
    }),
    true,
  );
});

test('shouldFallbackToRunnerForIosScreenshot rejects CoreDeviceError 10010 and other codes even with unsupported-capture text', () => {
  const error10010 = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr:
      'ERROR: This device does not support “Capture Screenshot” because it does not support screenshot capture. (com.apple.dt.CoreDeviceError error 10010)',
  });
  assert.equal(
    shouldFallbackToRunnerForIosScreenshot(error10010, {
      domain: 'com.apple.dt.CoreDeviceError',
      code: 10010,
    }),
    false,
  );

  const error3002 = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: UNSUPPORTED_CAPTURE_STDERR_3002,
  });
  assert.equal(
    shouldFallbackToRunnerForIosScreenshot(error3002, {
      domain: 'com.apple.dt.CoreDeviceError',
      code: 3002,
    }),
    false,
  );

  const wrongDomain = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: '',
  });
  assert.equal(
    shouldFallbackToRunnerForIosScreenshot(wrongDomain, {
      domain: 'NSPOSIXErrorDomain',
      code: 1001,
    }),
    false,
  );
});

test('captureCoreDeviceScreenshot falls back to XCTest runner when devicectl JSON carries only CoreDeviceError 1001', async () => {
  const tempDir = await mkdtempForTest('agent-device-ios-screenshot-');
  const outPath = path.join(tempDir, 'out.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let runnerCalls = 0;

  try {
    const facts = await withAppleToolProvider(
      createLocalAppleToolProvider({
        runCommand: async (_cmd, args) => {
          const jsonPath = extractJsonOutputPath(args);
          await fs.writeFile(
            jsonPath,
            JSON.stringify({
              error: {
                domain: 'com.apple.dt.CoreDeviceError',
                code: 1001,
              },
            }),
            'utf8',
          );
          return { exitCode: 1, stdout: '', stderr: '' };
        },
      }),
      async () =>
        await captureCoreDeviceScreenshot(IOS_DEVICE, outPath, {
          env: process.env,
          runRunnerCommand: async (_device, command) => {
            runnerCalls += 1;
            assert.equal(command.command, 'screenshot');
            return { imageBase64: pngBytes.toString('base64') };
          },
        }),
    );

    assert.equal(runnerCalls, 1);
    assert.deepEqual(facts, { iosPhysicalCaptureBackend: 'xctest' });
    assert.deepEqual(await fs.readFile(outPath), pngBytes);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('captureCoreDeviceScreenshot fails fast without fallback on CoreDeviceError 10010 or 3002', async () => {
  for (const [code, stderr] of [
    [10010, ''],
    [3002, UNSUPPORTED_CAPTURE_STDERR_3002],
  ] as const) {
    let runnerCalls = 0;
    await assert.rejects(
      withAppleToolProvider(
        createLocalAppleToolProvider({
          runCommand: async (_cmd, args) => {
            const jsonPath = extractJsonOutputPath(args);
            await fs.writeFile(
              jsonPath,
              JSON.stringify({
                error: {
                  domain: 'com.apple.dt.CoreDeviceError',
                  code,
                },
              }),
              'utf8',
            );
            return { exitCode: 1, stdout: '', stderr };
          },
        }),
        async () =>
          await captureCoreDeviceScreenshot(IOS_DEVICE, '/tmp/out.png', {
            env: process.env,
            runRunnerCommand: async () => {
              runnerCalls += 1;
              return {};
            },
          }),
      ),
      (error: unknown) => error instanceof AppError && error.code === 'COMMAND_FAILED',
    );
    assert.equal(runnerCalls, 0);
  }
});

test('shouldFallbackToRunnerForIosScreenshot ignores unrelated command failures', () => {
  const error = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: 'error: device is busy connecting',
  });
  assert.equal(shouldFallbackToRunnerForIosScreenshot(error), false);
});
