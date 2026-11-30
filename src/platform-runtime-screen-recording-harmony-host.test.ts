import { expect, test, vi } from 'vitest';
import { createHarmonyScreenRecordingHost } from './platform-runtime-screen-recording-harmony-host.ts';

const hdc = vi.hoisted(() => vi.fn());
vi.mock('@agent-device/platform-harmonyos', async () => {
  const { deviceShellArgv } = await import('@agent-device/kernel/device-shell');
  return {
    runHarmonyHdc: hdc,
    runHarmonyShell: (device: unknown, words: readonly string[], options: unknown) =>
      hdc(device, deviceShellArgv('adb', 'shell', words), options),
  };
});

const device = {
  platform: 'harmonyos' as const,
  id: 'harmony-device',
  name: 'Harmony device',
  kind: 'device' as const,
  target: 'mobile' as const,
  booted: true,
};

test('reports artifact removal only after a confirmed HDC success', async () => {
  hdc.mockResolvedValueOnce({ stdout: '', stderr: 'permission denied', exitCode: 1 });
  const host = createHarmonyScreenRecordingHost();

  await expect(host.remove(device, '/data/local/tmp/capture.mp4')).resolves.toBe(false);
  expect(hdc).toHaveBeenCalledWith(device, ['shell', 'rm', '-f', '/data/local/tmp/capture.mp4'], {
    allowFailure: true,
    signal: undefined,
  });
});

test('reads the staged byte count from focused HDC stat output', async () => {
  hdc.mockResolvedValueOnce({ stdout: '12345\n', stderr: '', exitCode: 0 });
  const host = createHarmonyScreenRecordingHost();

  await expect(host.stagedFileSize(device, '/data/local/tmp/capture.mp4')).resolves.toBe(12_345);
  expect(hdc).toHaveBeenCalledWith(
    device,
    ['shell', 'stat', '-c', '%s', '/data/local/tmp/capture.mp4'],
    { allowFailure: true, signal: undefined },
  );
});

test('distinguishes a failed media query from a successful empty lookup', async () => {
  hdc.mockResolvedValueOnce({ stdout: '', stderr: 'disconnected', exitCode: 1 });
  hdc.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
  const host = createHarmonyScreenRecordingHost();

  await expect(host.findMedia(device, 'capture.mp4')).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
  });
  await expect(host.findMedia(device, 'capture.mp4')).resolves.toBeUndefined();
});

test('keeps an ambiguous zero-row media query failure retryable', async () => {
  hdc.mockResolvedValueOnce({ stdout: 'find 0 result\n', stderr: '', exitCode: 255 });
  const host = createHarmonyScreenRecordingHost();

  await expect(host.findMedia(device, 'capture.mp4')).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
  });
});
