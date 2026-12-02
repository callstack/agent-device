import { describe, expect, test } from 'vitest';
import { createHarmonyHdcRunnerStub } from '../toolbox.fixtures.ts';
import { createHarmonyScreenRecorder } from './recorder.ts';

const device = {
  platform: 'harmonyos' as const,
  id: 'harmony-device',
  name: 'Harmony device',
  kind: 'device' as const,
  target: 'mobile' as const,
  booted: true,
};

describe('the HarmonyOS screen recorder', () => {
  test('removes staged media only after HDC confirms', async () => {
    const hdc = createHarmonyHdcRunnerStub([{ exitCode: 1, stderr: 'permission denied' }]);
    const recorder = createHarmonyScreenRecorder(hdc);

    await expect(recorder.remove(device, '/data/local/tmp/capture.mp4')).resolves.toBe(false);
    expect(hdc.calls[0]).toMatchObject({
      kind: 'runShell',
      target: 'harmony-device',
      args: ['rm', '-f', '/data/local/tmp/capture.mp4'],
      options: { allowFailure: true },
    });
  });

  test('reports staged absence only from a successful listing of the staging directory', async () => {
    const hdc = createHarmonyHdcRunnerStub([
      { stdout: '.\n..\nother.mp4\nagent-device-list-exit=0\n' },
      // Siblings whose names differ from the target only by spaces are other files.
      { stdout: '.\n..\ncapture.mp4 \n capture.mp4\nagent-device-list-exit=0\n' },
      { stdout: '.\r\n..\r\ncapture.mp4\r\nagent-device-list-exit=0\r\n' },
      // A listing that failed reads as nothing on the device, so it proves no absence.
      { stdout: 'agent-device-list-exit=1\n' },
      // HDC exited zero but the device printed nothing.
      { stdout: '' },
    ]);
    const recorder = createHarmonyScreenRecorder(hdc);
    const remotePath = '/data/local/tmp/capture.mp4';

    await expect(recorder.stagedPresence(device, remotePath)).resolves.toBe('absent');
    await expect(recorder.stagedPresence(device, remotePath)).resolves.toBe('absent');
    await expect(recorder.stagedPresence(device, remotePath)).resolves.toBe('present');
    await expect(recorder.stagedPresence(device, remotePath)).resolves.toBe('unavailable');
    await expect(recorder.stagedPresence(device, remotePath)).resolves.toBe('unavailable');
    expect(hdc.calls[0]?.args).toEqual([
      'sh',
      '-c',
      "ls -1a '/data/local/tmp'; echo agent-device-list-exit=$?",
    ]);
  });

  test('reports media absence only from the count the media tool printed', async () => {
    // The replies a HarmonyOS handset printed: a lookup that finds nothing exits 255.
    const hdc = createHarmonyHdcRunnerStub([
      { stdout: 'find 0 result\nagent-device-media-query-exit=255\n' },
      {
        stdout:
          'find 1 result\nuri\n"file://media/Photo/26/VID_1/record.mp4"\nagent-device-media-query-exit=0\n',
      },
      { stdout: 'find 0 result\r\nagent-device-media-query-exit=255\r\n' },
      // A failed lookup prints no count, and a cut-off reply prints no marker.
      { stdout: 'query failed\nagent-device-media-query-exit=1\n' },
      { stdout: 'agent-device-media-query-exit=0\n' },
      { stdout: 'find 0 result\n' },
      { stdout: '' },
    ]);
    const recorder = createHarmonyScreenRecorder(hdc);

    await expect(recorder.mediaPresence(device, 'record.mp4')).resolves.toBe('absent');
    await expect(recorder.mediaPresence(device, 'record.mp4')).resolves.toBe('present');
    await expect(recorder.mediaPresence(device, 'record.mp4')).resolves.toBe('absent');
    for (let reply = 0; reply < 4; reply += 1) {
      await expect(recorder.mediaPresence(device, 'record.mp4')).resolves.toBe('unavailable');
    }
    expect(hdc.calls[0]?.args).toEqual([
      'sh',
      '-c',
      "mediatool query 'record.mp4' -u; echo agent-device-media-query-exit=$?",
    ]);
  });

  test('reads the staged byte count from focused HDC stat output', async () => {
    const hdc = createHarmonyHdcRunnerStub([{ stdout: '12345\n' }]);
    const recorder = createHarmonyScreenRecorder(hdc);

    await expect(recorder.stagedFileSize(device, '/data/local/tmp/capture.mp4')).resolves.toBe(
      12_345,
    );
    expect(hdc.calls[0]?.args).toEqual(['stat', '-c', '%s', '/data/local/tmp/capture.mp4']);
  });

  test('treats a failed or unusable stat as no staged size', async () => {
    const failing = createHarmonyScreenRecorder(createHarmonyHdcRunnerStub([{ exitCode: 1 }]));
    await expect(failing.stagedFileSize(device, '/data/local/tmp/capture.mp4')).resolves.toBe(
      undefined,
    );

    const unreadable = createHarmonyScreenRecorder(
      createHarmonyHdcRunnerStub([{ stdout: 'not-a-size\n' }]),
    );
    await expect(unreadable.stagedFileSize(device, '/data/local/tmp/capture.mp4')).resolves.toBe(
      undefined,
    );
  });

  test('reads the media uri the device reports for the recorded file name', async () => {
    const hdc = createHarmonyHdcRunnerStub([
      { stdout: 'FileID: 12 file://media/Video/record.mp4\n' },
    ]);
    const recorder = createHarmonyScreenRecorder(hdc);

    await expect(recorder.findMedia(device, 'record.mp4')).resolves.toBe(
      'file://media/Video/record.mp4',
    );
    expect(hdc.calls[0]?.args).toEqual(['mediatool', 'query', 'record.mp4', '-u']);
  });

  test('starts and stops the recorder ability through the shell route', async () => {
    const hdc = createHarmonyHdcRunnerStub();
    const recorder = createHarmonyScreenRecorder(hdc);

    await recorder.start(device, 'record.mp4');
    await recorder.stop(device);

    expect(hdc.calls.map((call) => call.args)).toEqual([
      [
        'aa',
        'start',
        '-b',
        'com.huawei.hmos.screenrecorder',
        '-a',
        'com.huawei.hmos.screenrecorder.ServiceExtAbility',
        '--ps',
        'CustomizedFileName',
        'record.mp4',
      ],
      [
        'aa',
        'start',
        '-b',
        'com.huawei.hmos.screenrecorder',
        '-a',
        'com.huawei.hmos.screenrecorder.ServiceExtAbility',
      ],
    ]);
  });

  test('stages and pulls media through the documented HDC file commands', async () => {
    const hdc = createHarmonyHdcRunnerStub();
    const recorder = createHarmonyScreenRecorder(hdc);

    await expect(
      recorder.stageMedia(device, {
        mediaUri: 'file://media/Video/record.mp4',
        remotePath: '/data/local/tmp/capture.mp4',
      }),
    ).resolves.toBe(true);
    await recorder.pull(device, {
      remotePath: '/data/local/tmp/capture.mp4',
      outputPath: '/tmp/capture.mp4',
    });

    expect(hdc.calls.map((call) => [call.kind, call.args])).toEqual([
      [
        'runShell',
        ['mediatool', 'recv', 'file://media/Video/record.mp4', '/data/local/tmp/capture.mp4'],
      ],
      ['run', ['file', 'recv', '/data/local/tmp/capture.mp4', '/tmp/capture.mp4']],
    ]);
  });

  test('reports media removal only when the device confirms the delete', async () => {
    const removed = createHarmonyHdcRunnerStub();
    await expect(
      createHarmonyScreenRecorder(removed).removeMedia(device, 'file://media/Video/record.mp4'),
    ).resolves.toBe(true);
    expect(removed.calls[0]?.args).toEqual([
      'mediatool',
      'delete',
      'file://media/Video/record.mp4',
    ]);

    const refused = createHarmonyHdcRunnerStub([{ exitCode: 1 }]);
    await expect(
      createHarmonyScreenRecorder(refused).removeMedia(device, 'file://media/Video/record.mp4'),
    ).resolves.toBe(false);
  });
});
