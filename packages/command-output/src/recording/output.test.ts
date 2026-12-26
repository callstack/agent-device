import { describe, expect, test } from 'vitest';
import { dispatchCliOutput } from '../cli-output.ts';
import { recordCliOutput } from './output.ts';

/**
 * The record output as the CLI prints it. Its stdout is the path a caller parses, so the dispatcher prints the response
 * warning on stderr.
 */
async function printRecord(result: Record<string, unknown>) {
  const output = await dispatchCliOutput({
    env: {},
    stderrIsTTY: false,
    name: 'record',
    input: {},
    result,
  });
  return output!;
}

describe('recordCliOutput', () => {
  test('prints session state directory for record-created sessions', () => {
    const output = recordCliOutput({
      recording: 'started',
      outPath: '/tmp/recording.mp4',
      sessionStateDir: '/tmp/agent-device/sessions/cwd_123_default',
    });

    expect(output.text).toBe(
      ['/tmp/recording.mp4', 'Session state: /tmp/agent-device/sessions/cwd_123_default'].join(
        '\n',
      ),
    );
  });

  test('prints stamped marker label and timestamp for record mark', () => {
    const output = recordCliOutput({
      recording: 'marked',
      label: 'checkout complete',
      tMs: 1420,
    });

    expect(output.text).toBe('Marked "checkout complete" at 1420ms');
  });

  test('escapes newlines and terminal escape sequences in record mark labels', () => {
    const output = recordCliOutput({
      recording: 'marked',
      label: 'step\n\u001b[31mred\u001b[0m\u009b2J',
      tMs: 250,
    });

    expect(output.text).toBe(String.raw`Marked "step\n\u001b[31mred\u001b[0m\u009b2J" at 250ms`);
    expect(output.text).not.toContain('\n');
    expect(output.text).not.toContain('\u001b');
    expect(output.text).not.toContain('\u009b');
  });

  test('prints chunked Android recording paths clearly for human stdout', async () => {
    const output = await printRecord({
      recording: 'stopped',
      outPath: '/tmp/recording.mp4',
      telemetryPath: '/tmp/recording.gesture-telemetry.json',
      warning:
        'Android adb screenrecord is capped at 180s, so this recording was split into multiple MP4 chunks.',
      overlayWarning:
        'touch overlay burn-in is skipped for chunked Android recordings; returning raw chunks plus gesture telemetry',
      chunks: [
        { index: 1, path: '/tmp/recording.mp4' },
        { index: 2, path: '/tmp/recording.part-002.mp4' },
      ],
    });

    expect(output.text).toBe(
      [
        'Recording chunks:',
        '  1: /tmp/recording.mp4',
        '  2: /tmp/recording.part-002.mp4',
        'Telemetry: /tmp/recording.gesture-telemetry.json',
        'Overlay warning: touch overlay burn-in is skipped for chunked Android recordings; returning raw chunks plus gesture telemetry',
      ].join('\n'),
    );
    expect(output.stderr).toBe(
      'Warning: Android adb screenrecord is capped at 180s, so this recording was split into multiple MP4 chunks.\n',
    );
    expect(output.data).toMatchObject({
      chunks: [
        { index: 1, path: '/tmp/recording.mp4' },
        { index: 2, path: '/tmp/recording.part-002.mp4' },
      ],
    });
  });
});

test.each([
  {
    name: 'a single recording',
    data: { outPath: '/tmp/r.mp4', warning: 'Overlay skipped\nfor this run' },
  },
  {
    name: 'chunked recordings',
    data: {
      outPath: '/tmp/r.mp4',
      chunks: [
        { index: 1, path: '/tmp/r.mp4' },
        { index: 2, path: '/tmp/r.part-002.mp4' },
      ],
      warning: 'Overlay skipped\nfor this run',
    },
  },
])('record folds a multi-line warning onto one Warning line ($name)', async ({ data }) => {
  const output = await printRecord(data);

  expect(output.stderr).toBe('Warning: Overlay skipped for this run\n');
  expect(output.text).not.toContain('Overlay skipped');
});

test.each([
  { name: 'inside a path segment', outPath: '/tmp/Overlay skipped/recording.mp4' },
  { name: 'as a whole line of the path', outPath: '/tmp/clip\nOverlay skipped' },
])('record prints its warning even when the warning text appears $name', async ({ outPath }) => {
  const output = await printRecord({ outPath, warning: 'Overlay skipped' });

  expect(output.text).toBe(outPath);
  expect(output.stderr).toBe('Warning: Overlay skipped\n');
});

test('a reboot-ended record stop prints no path and its warning on stderr', async () => {
  const output = await printRecord({
    recording: 'stopped',
    reason: 'boot-ended',
    recorder: 'confirmed',
    artifactStatus: 'unavailable',
    artifacts: [],
    warning: 'The Android device rebooted and ended the recording. No video was exported.',
  });

  expect(output.text).toBe('');
  expect(output.stderr).toBe(
    'Warning: The Android device rebooted and ended the recording. No video was exported.\n',
  );
});
