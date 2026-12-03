import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { normalizeError } from '@agent-device/kernel/errors';
import { createLiveTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { createPlatformRuntimeGateway } from './platform-runtime.ts';
import { createHarmonyScreenRecordingHost } from './platform-runtime-screen-recording-harmony-host.ts';

const hdc = vi.hoisted(() => vi.fn());
vi.mock(import('@agent-device/host-kit/command'), async (importOriginal) => ({
  ...(await importOriginal()),
  runCmd: hdc,
}));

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
  expect(hdc).toHaveBeenCalledWith(
    'hdc',
    ['-t', device.id, 'shell', 'rm', '-f', '/data/local/tmp/capture.mp4'],
    expect.objectContaining({ allowFailure: true }),
  );
});

test('reads the staged byte count from focused HDC stat output', async () => {
  hdc.mockResolvedValueOnce({ stdout: '12345\n', stderr: '', exitCode: 0 });
  const host = createHarmonyScreenRecordingHost();

  await expect(host.stagedFileSize(device, '/data/local/tmp/capture.mp4')).resolves.toBe(12_345);
  expect(hdc).toHaveBeenCalledWith(
    'hdc',
    ['-t', device.id, 'shell', 'stat', '-c', '%s', '/data/local/tmp/capture.mp4'],
    expect.objectContaining({ allowFailure: true }),
  );
});

test('distinguishes a failed media query from a successful zero-row lookup', async () => {
  hdc.mockResolvedValueOnce({ stdout: '', stderr: 'disconnected', exitCode: 1 });
  hdc.mockResolvedValueOnce({ stdout: 'find 0 result', stderr: '', exitCode: 0 });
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

test.each(['', 'unexpected response', 'find 1 result\nuri\n"file://media/Photo/other.mp4"'])(
  'keeps an unrecognized query pending (%j)',
  async (stdout) => {
    hdc.mockResolvedValueOnce({ stdout, stderr: '', exitCode: 0 });
    await expect(
      createHarmonyScreenRecordingHost().findMedia(device, 'capture.mp4'),
    ).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
    });
  },
);

test('preserves an HDC failure report when the target answers the follow-up probe', async () => {
  hdc.mockResolvedValueOnce({ stdout: '', stderr: '[Fail]Device not connected', exitCode: 0 });
  hdc.mockResolvedValueOnce({ stdout: 'hdc-connected\n', stderr: '', exitCode: 0 });
  const result = createHarmonyScreenRecordingHost().remove(device, '/data/local/tmp/capture.mp4');
  await expect(result.catch(normalizeError)).resolves.toMatchObject({
    message: 'HDC reported a failure: [Fail]Device not connected',
    details: { exitCode: 0, stderr: '[Fail]Device not connected' },
  });
  await expect(result).rejects.not.toMatchObject({ details: { reason: 'transport-failed' } });
});

test('a lost HDC target keeps recording cleanup pending until media can be queried', async () => {
  const root = mkdtempForTestSync('harmony-recording-disconnect-');
  const gateway = createPlatformRuntimeGateway({
    host: createLiveTestHostEnvironment(),
    stateDir: root,
    sessionsDir: root,
    resolveSessionArtifacts: () => ({
      outputPath: path.join(root, 'app.log'),
      pidPath: path.join(root, 'app-log.pid'),
    }),
  });
  const success = { exitCode: 0, stdout: 'start ability successfully', stderr: '' };
  const empty = { exitCode: 0, stdout: '', stderr: '' };
  const lost = { ...empty, stdout: '[Fail]Not match target founded, check connect-key please' };
  try {
    const binding = await gateway.bind({
      device,
      intent: { kind: 'ordinary' },
      scope: {
        signal: new AbortController().signal,
        diagnostics: { emit: () => {} },
        progress: { report: () => {} },
      },
    });
    hdc.mockResolvedValueOnce(success);
    const started = await binding.operations.screenRecordingStart!({
      sessionId: 'one',
      outputPath: path.join(root, 'capture.mp4'),
      scope: 'device',
      showTouches: false,
      hideTouchesRequested: false,
      recordOnlySession: false,
      fence: { token: 'fence', generation: 1 },
    });
    const handle = started.pendingHandle.transfer();
    hdc.mockResolvedValueOnce(success).mockResolvedValueOnce(lost).mockResolvedValueOnce(lost);
    await expect(handle.finish()).rejects.toMatchObject({ code: 'COMMAND_FAILED' });

    hdc
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...empty, stderr: '[Fail]Device not connected' })
      .mockResolvedValueOnce(lost);
    await expect(handle.forceCleanup()).resolves.toMatchObject({
      status: 'cleanup-pending',
      reason: 'transport-failed',
    });

    hdc.mockResolvedValueOnce(empty).mockResolvedValueOnce({ ...empty, stdout: 'find 0 result' });
    await expect(handle.forceCleanup()).resolves.toEqual({ status: 'cleaned' });
  } finally {
    await gateway.shutdown();
  }
});
