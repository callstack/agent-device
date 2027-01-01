import { describe, expect, test } from 'vitest';
import type { CliFlags } from '@agent-device/contracts/command';
import { alertCliReader, alertDaemonWriter } from './alert.ts';
import { diffCommandFacet, diffCliReader } from './diff.ts';
import {
  screenshotCliReader,
  screenshotDaemonWriter,
  screenshotCommandFacet,
} from './screenshot.ts';
import { snapshotCommandFacet, snapshotCliReader } from './snapshot.ts';
import { waitCommandFacet, waitCliReader, waitDaemonWriter } from './wait.ts';

test('snapshot, diff and wait accept zero depth and reject negative depth', () => {
  for (const { metadata } of [snapshotCommandFacet, diffCommandFacet, waitCommandFacet]) {
    const input = metadata.name === 'diff' ? { kind: 'snapshot' } : {};
    expect(metadata.inputSchema.properties?.depth).toMatchObject({ minimum: 0 });
    expect(metadata.readInput({ ...input, depth: 0 })).toMatchObject({ depth: 0 });
    expectInvalidArgs(() => metadata.readInput({ ...input, depth: -1 }), 'depth');
  }
});

test('structured diff rejects the CLI-only screenshot kind', () => {
  expectInvalidArgs(() => diffCommandFacet.metadata.readInput({ kind: 'screenshot' }), 'kind');
});

function flags(overrides: Partial<CliFlags> = {}): CliFlags {
  return overrides as CliFlags;
}

function expectInvalidArgs(fn: () => unknown, messageFragment: string) {
  expect(fn).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      message: expect.stringContaining(messageFragment),
    }),
  );
}

describe('capture command interface', () => {
  test('reads snapshot flags', () => {
    expect(
      snapshotCliReader(
        [],
        flags({
          snapshotInteractiveOnly: true,
          snapshotDepth: 3,
          snapshotScope: 'Login',
          snapshotRaw: true,
          snapshotCustomActions: true,
          snapshotForceFull: true,
          timeoutMs: 10_000,
        }),
      ),
    ).toMatchObject({
      interactiveOnly: true,
      depth: 3,
      scope: 'Login',
      raw: true,
      customActions: true,
      forceFull: true,
      timeoutMs: 10_000,
    });
  });

  test('reads screenshot path and writes screenshot flags', () => {
    const input = screenshotCliReader(
      ['page.png'],
      flags({
        screenshotScreenMask: 'black',
        screenshotPixelDensity: 2,
        screenshotFullscreen: true,
        screenshotScale: 0.3,
      }),
    );
    expect(input).toMatchObject({
      path: 'page.png',
      pixelDensity: 2,
      screenMask: 'black',
      fullscreen: true,
      scale: 0.3,
    });
    expect(screenshotDaemonWriter(input)).toMatchObject({
      command: 'screenshot',
      positionals: ['page.png'],
      options: {
        screenshotPixelDensity: 2,
        screenshotScreenMask: 'black',
        screenshotFullscreen: true,
        screenshotScale: 0.3,
      },
    });
  });

  test('reads and writes screenshot status-bar normalization flag', () => {
    const input = screenshotCliReader(['page.png'], flags({ screenshotNormalizeStatusBar: true }));
    expect(input).toMatchObject({
      path: 'page.png',
      normalizeStatusBar: true,
    });
    expect(screenshotDaemonWriter(input)).toMatchObject({
      command: 'screenshot',
      options: {
        screenshotNormalizeStatusBar: true,
      },
    });
  });

  // `--out` is the flag agents reach for, and a batch step used to lose its
  // `{"out":...}` value without a trace because the field projection read
  // `path` alone.
  test('reads screenshot out as the structured spelling of path', () => {
    expect(screenshotCommandFacet.metadata.readInput({ out: 'page.png' })).toMatchObject({
      path: 'page.png',
    });
    expect(
      screenshotCommandFacet.metadata.readInput({ path: 'page.png', out: 'page.png' }),
    ).toMatchObject({ path: 'page.png' });
    expectInvalidArgs(
      () => screenshotCommandFacet.metadata.readInput({ path: 'a.png', out: 'b.png' }),
      'Expected out to match path when both are set.',
    );
    // One key stays advertised: the alias declares itself, and model-facing
    // schemas hide it by audience.
    expect(screenshotCommandFacet.metadata.inputAudience.out).toEqual({
      kind: 'alias',
      of: 'path',
    });
  });

  test('reads and writes the screenshot capture backend', () => {
    const input = screenshotCliReader(['page.png'], flags({ screenshotCaptureBackend: 'runner' }));
    expect(input).toMatchObject({ path: 'page.png', captureBackend: 'runner' });
    expect(screenshotDaemonWriter(input)).toMatchObject({
      command: 'screenshot',
      options: { screenshotCaptureBackend: 'runner' },
    });
  });

  test('reads diff snapshot input only', () => {
    const input = diffCliReader(['snapshot'], flags({ snapshotDepth: 4, out: './diff.json' }));
    expect(input).toMatchObject({
      kind: 'snapshot',
      depth: 4,
    });
    // `diff snapshot` never writes a file, so the reader carries no out for it.
    expect(input).not.toHaveProperty('out');
    expectInvalidArgs(() => diffCliReader(['screenshot'], flags()), 'Only diff snapshot');
  });

  test('reads and writes wait targets', () => {
    expect(waitCliReader(['text', 'Ready', '5000'], flags())).toMatchObject({
      text: 'Ready',
      timeoutMs: 5000,
    });
    expect(waitDaemonWriter({ text: 'Ready', timeoutMs: 5000 })).toMatchObject({
      command: 'wait',
      positionals: ['text', 'Ready', '5000'],
    });
    expect(waitDaemonWriter({ durationMs: 0 }).positionals).toEqual(['0']);
    expect(waitDaemonWriter({ ref: '@e1', timeoutMs: 5000 }).positionals).toEqual(['@e1', '5000']);
    expect(waitDaemonWriter({ selector: 'id=a' }).positionals).toEqual(['id=a']);
    expectInvalidArgs(() => waitDaemonWriter({ selector: '' }), 'Invalid wait selector');
    expectInvalidArgs(() => waitDaemonWriter({ absent: '' }), 'Invalid wait absent selector');
    expectInvalidArgs(() => waitDaemonWriter({ text: 'Ready', ref: '@e1' }), 'exactly one');
  });

  test.each([
    { args: ['0', 'label="Ready"'] },
    { args: ['1', '200'] },
    { args: ['-1'] },
    { args: ['   '] },
  ])('refuses invalid fixed waits $args', ({ args }) => {
    expectInvalidArgs(() => waitCliReader(args, flags()), 'wait <ms>');
  });

  test.each([
    { args: ['@e12', '2s'] },
    { args: ['@e12', '-1'] },
    { args: ['@e12', '   '] },
    { args: ['@e12', 'extra', '2000'] },
    { args: ['@e12', '1000', '2000'] },
  ])('refuses invalid ref waits $args', ({ args }) => {
    expectInvalidArgs(() => waitCliReader(args, flags()), 'wait @ref [timeoutMs]');
  });

  test.each([
    { args: ['0'] },
    { args: ['1500'] },
    { args: ['@e12'] },
    { args: ['@e12-s3', '0'] },
    { args: ['@e12', '2000'] },
    { args: ['text', '0042', '2000'] },
  ])('preserves wait arguments $args through the CLI', ({ args }) => {
    expect(waitDaemonWriter(waitCliReader(args, flags())).positionals).toEqual(args);
  });

  test('reads and writes strict wait absent targets', () => {
    expect(waitCliReader(['absent', 'label="Removed"', '5000'], flags())).toMatchObject({
      absent: 'label="Removed"',
      timeoutMs: 5000,
    });
    expect(waitDaemonWriter({ absent: 'label="Removed"', timeoutMs: 5000 })).toMatchObject({
      command: 'wait',
      positionals: ['absent', 'label="Removed"', '5000'],
    });
  });

  test('refuses wait absent scope and depth with typed invalid arguments', () => {
    expectInvalidArgs(
      () => waitCliReader(['absent', 'label="Removed"'], flags({ snapshotScope: 'Root' })),
      '--scope',
    );
    expectInvalidArgs(
      () => waitCliReader(['absent', 'label="Removed"'], flags({ snapshotDepth: 2 })),
      '--depth',
    );
    expectInvalidArgs(
      () => waitDaemonWriter({ absent: 'label="Removed"', scope: 'Root' }),
      '--scope',
    );
    expectInvalidArgs(() => waitDaemonWriter({ absent: 'label="Removed"', depth: 2 }), '--depth');
  });

  test('reads and writes wait stable with defaults', () => {
    expect(waitCliReader(['stable'], flags())).toMatchObject({ stable: true });
    expect(waitDaemonWriter({ stable: true })).toMatchObject({
      command: 'wait',
      positionals: ['stable'],
    });
  });

  test('reads and writes wait stable with quietMs and timeoutMs', () => {
    expect(waitCliReader(['stable', '500', '10000'], flags())).toMatchObject({
      stable: true,
      quietMs: 500,
      timeoutMs: 10_000,
    });
    expect(waitDaemonWriter({ stable: true, quietMs: 500, timeoutMs: 10_000 })).toMatchObject({
      command: 'wait',
      positionals: ['stable', '500', '10000'],
    });
  });

  test('preserves a quiet window supplied without a timeout', () => {
    const input = waitCliReader(['stable', '500'], flags());
    expect(waitDaemonWriter(input).positionals).toEqual(['stable', '500']);
  });

  test.each([
    { durations: ['5s'] },
    { durations: ['500', '2s'] },
    { durations: ['-500'] },
    { durations: ['500', '-2000'] },
    { durations: ['500', '2000', '999'] },
    { durations: ['   '] },
  ])('refuses malformed wait stable arguments $durations', ({ durations }) => {
    expectInvalidArgs(
      () => waitCliReader(['stable', ...durations], flags()),
      'wait stable [quietMs] [timeoutMs]',
    );
  });

  test('rejects wait stable combined with another target', () => {
    expectInvalidArgs(() => waitDaemonWriter({ stable: true, text: 'Ready' }), 'exactly one');
  });

  test('treats stable: false as inactive rather than a wait stable target', () => {
    expectInvalidArgs(() => waitDaemonWriter({ stable: false }), 'exactly one');
    expect(waitDaemonWriter({ stable: false, text: 'Ready', timeoutMs: 5000 })).toMatchObject({
      command: 'wait',
      positionals: ['text', 'Ready', '5000'],
    });
  });

  test('rejects wait stable timeoutMs without quietMs', () => {
    expectInvalidArgs(
      () => waitDaemonWriter({ stable: true, timeoutMs: 10_000 }),
      'quietMs before timeoutMs',
    );
  });

  test('reads and writes wait --timeout as the positional budget and rejects conflicts', () => {
    const input = waitCliReader(['text', 'OTP'], flags({ timeoutMs: 20_000 }));
    expect(input).toMatchObject({ text: 'OTP', timeoutMs: 20_000 });
    expect(waitDaemonWriter(input)).toMatchObject({
      command: 'wait',
      positionals: ['text', 'OTP', '20000'],
    });
    expect(waitCliReader(['text', 'OTP', '20000'], flags({ timeoutMs: 20_000 }))).toMatchObject({
      text: 'OTP',
      timeoutMs: 20_000,
    });
    expect(waitCliReader(['absent', 'label="Removed"'], flags({ timeoutMs: 5000 }))).toMatchObject({
      absent: 'label="Removed"',
      timeoutMs: 5000,
    });
    const absentTextInput = waitCliReader(
      ['absent', 'text', 'Loading'],
      flags({ timeoutMs: 5000 }),
    );
    expect(absentTextInput).toMatchObject({
      absentText: 'Loading',
      timeoutMs: 5000,
    });
    expect(waitDaemonWriter(absentTextInput)).toMatchObject({
      command: 'wait',
      positionals: ['absent', 'text', 'Loading', '5000'],
    });
    expectInvalidArgs(
      () => waitCliReader(['text', 'OTP', '5000'], flags({ timeoutMs: 20_000 })),
      'Conflicting wait timeout',
    );
    expectInvalidArgs(
      () => waitCliReader(['1500'], flags({ timeoutMs: 2000 })),
      'does not accept --timeout',
    );
    expectInvalidArgs(
      () => waitDaemonWriter(waitCliReader(['stable'], flags({ timeoutMs: 5000 }))),
      'wait stable requires quietMs before timeoutMs',
    );
    expect(waitCliReader(['stable', '500'], flags({ timeoutMs: 5000 }))).toMatchObject({
      stable: true,
      quietMs: 500,
      timeoutMs: 5000,
    });
    expectInvalidArgs(
      () => waitDaemonWriter(waitCliReader(['text', 'OTP'], flags({ timeoutMs: 2_147_483_648 }))),
      'cannot exceed',
    );
  });

  test('reads and writes alert action and timeout', () => {
    expect(alertCliReader(['wait', '3000'], flags())).toMatchObject({
      action: 'wait',
      timeoutMs: 3000,
    });
    expect(alertDaemonWriter({ action: 'dismiss', timeoutMs: 1000 })).toMatchObject({
      command: 'alert',
      positionals: ['dismiss', '1000'],
    });
  });
});

test('refuses invalid screen-mask inputs from structured clients', () => {
  expectInvalidArgs(
    () => screenshotDaemonWriter({ screenMask: 'alpha' }),
    '--screen-mask must be black',
  );
});

test('screenshot exposes the screen mask enum in the shared Node and MCP input schema', () => {
  expect(screenshotCommandFacet.metadata.inputSchema.properties?.screenMask).toMatchObject({
    type: 'string',
    enum: ['black'],
  });
});
