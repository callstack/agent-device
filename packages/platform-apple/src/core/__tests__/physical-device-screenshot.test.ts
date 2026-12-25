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

test('captureCoreDeviceScreenshot invokes devicectl with the current capture-screenshot syntax', async () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];

  await withAppleToolProvider(
    createLocalAppleToolProvider({
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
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

  assert.deepEqual(calls, [
    {
      cmd: 'xcrun',
      args: [
        'devicectl',
        'device',
        'capture',
        'screenshot',
        '--device',
        IOS_DEVICE.id,
        '--destination',
        '/tmp/out.png',
      ],
    },
  ]);
});

test('shouldFallbackToRunnerForIosScreenshot detects removed devicectl subcommand output', () => {
  const error = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: "error: Unknown option '--device'",
  });
  assert.equal(shouldFallbackToRunnerForIosScreenshot(error), true);
});

test('shouldFallbackToRunnerForIosScreenshot detects CoreDeviceError 1001 unsupported screenshot capture', () => {
  const error = new AppError(
    'COMMAND_FAILED',
    'Failed to capture iOS screenshot: This device does not support “Capture Screenshot” because it does not support screenshot capture. (com.apple.dt.CoreDeviceError error 1001 (0x3E9)).',
    {
      stderr:
        'ERROR: This device does not support “Capture Screenshot” because it does not support screenshot capture. (com.apple.dt.CoreDeviceError error 1001 (0x3E9))',
    },
  );
  assert.equal(shouldFallbackToRunnerForIosScreenshot(error), true);
});

test('captureCoreDeviceScreenshot falls back to XCTest runner on CoreDeviceError 1001', async () => {
  const tempDir = await mkdtempForTest('agent-device-ios-screenshot-');
  const outPath = path.join(tempDir, 'out.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let runnerCalls = 0;

  try {
    const facts = await withAppleToolProvider(
      createLocalAppleToolProvider({
        runCommand: async () => ({
          exitCode: 1,
          stdout: '',
          stderr:
            'ERROR: This device does not support “Capture Screenshot” because it does not support screenshot capture. (com.apple.dt.CoreDeviceError error 1001 (0x3E9))',
        }),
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

test('shouldFallbackToRunnerForIosScreenshot ignores unrelated command failures', () => {
  const error = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: 'error: device is busy connecting',
  });
  assert.equal(shouldFallbackToRunnerForIosScreenshot(error), false);
});

test('shouldFallbackToRunnerForIosScreenshot ignores unrelated CoreDevice errors', () => {
  const error = new AppError('COMMAND_FAILED', 'Failed to capture iOS screenshot', {
    stderr: 'ERROR: The device is locked. (com.apple.dt.CoreDeviceError error 3002)',
  });
  assert.equal(shouldFallbackToRunnerForIosScreenshot(error), false);
});
