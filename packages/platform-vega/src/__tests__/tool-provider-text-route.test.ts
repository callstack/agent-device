import assert from 'node:assert/strict';
import path from 'node:path';
import { beforeEach, test, vi } from 'vitest';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { mkdtempForTestSync } from './tmp-dir.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn(), whichCmd: vi.fn() };
});

vi.mock('../device-shell.ts', () => ({ openVegaDeviceShell: vi.fn() }));

import { runCmd, whichCmd } from '@agent-device/host-kit/command';
import { openVegaDeviceShell } from '../device-shell.ts';
import { createLocalVegaCliAdapter } from '../tool-provider.ts';

const mockRunCmd = vi.mocked(runCmd);
const mockWhichCmd = vi.mocked(whichCmd);
const mockOpenShell = vi.mocked(openVegaDeviceShell);

const scratch = mkdtempForTestSync('vega-text-route-');
const HOST: HostEnvironment = {
  env: { PATH: path.join(scratch, 'empty-bin'), HOME: scratch },
  cwd: scratch,
};

/**
 * A device at `serial` whose `vda` route resolves, and whose shell answers every command the way `answer` does.
 * Each test names its own serial: an open shell is shared per host and serial, as it is in the daemon.
 */
function deviceReachableByVda(
  serial: string,
  answer: { stdout: string; exitCode: number; stderr?: string },
) {
  mockWhichCmd.mockResolvedValue(true);
  mockRunCmd.mockImplementation(async (executable: string, args: readonly string[] = []) => {
    if (executable === 'vega' && args[0] === 'which') {
      return { exitCode: 0, stdout: '/fake/vda\n', stderr: '' };
    }
    if (executable === '/fake/vda' && args[0] === 'devices') {
      return { exitCode: 0, stdout: `${serial} device\n`, stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  });
  mockOpenShell.mockReturnValue({
    run: async () => ({
      stdout: answer.stdout,
      stderr: answer.stderr ?? '',
      exitCode: answer.exitCode,
    }),
    isClosed: false,
  });
}

beforeEach(() => {
  mockRunCmd.mockReset();
  mockWhichCmd.mockReset();
  mockOpenShell.mockReset();
});

/**
 * An interactive shell echoes the line it was handed, so a refused `send_text` comes back with the typed text in
 * its stdout. The caller reports that stdout in the error details, so the provider must not let a failed text
 * command through even though its caller passed `allowFailure`.
 */
test('a failed text entry refuses without carrying the typed text in its details', async () => {
  const device = '192.0.2.7:5555';
  deviceReachableByVda(device, {
    stdout:
      "inputd-cli send_text 'hunter2' --holdShift; echo __AGENT_DEVICE_VEGA_END_3__ $?\nhunter2\n",
    exitCode: 1,
  });

  await assert.rejects(
    createLocalVegaCliAdapter(HOST).runOnDevice(
      device,
      "inputd-cli send_text 'hunter2' --holdShift",
      {
        carriesText: true,
        allowFailure: true,
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error, 'the failure is an error');
      const reported = JSON.stringify((error as { details?: unknown }).details ?? {});
      assert.ok(!reported.includes('hunter2'), `the typed text leaked: ${reported}`);
      assert.ok(!reported.includes('send_text'), `the command leaked: ${reported}`);
      return true;
    },
  );
});

test('a failed ordinary device command still answers a caller that allowed failure', async () => {
  const device = '192.0.2.9:5555';
  deviceReachableByVda(device, { stdout: 'no such file', exitCode: 127 });

  const result = await createLocalVegaCliAdapter(HOST).runOnDevice(device, 'loggingctl log', {
    allowFailure: true,
  });

  assert.equal(result.exitCode, 127);
  assert.equal(result.stdout, 'no such file');
});
