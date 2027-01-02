import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { mkdtempForTest } from './__tests__/tmp-dir.ts';

const ROOT = path.resolve(import.meta.dirname, '../../../apple/simulator-input');

describe.skipIf(process.platform !== 'darwin')('simulator contact supervisor', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtempForTest('simulator-supervisor-');
    const source = path.join(import.meta.dirname, 'simulator-input', 'fixtures', 'supervisor.c');
    await runCmd(
      'xcrun',
      [
        '--sdk',
        'macosx',
        'clang',
        '-std=gnu17',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-I',
        ROOT,
        source,
        '-o',
        path.join(dir, 'supervisor'),
      ],
      { timeoutMs: 30_000 },
    );
  }, 35_000);
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const supervise = async (sender: string) => {
    const run = await runCmd(path.join(dir, 'supervisor'), [sender], { timeoutMs: 10_000 });
    return JSON.parse(run.stdout) as Record<string, number> & {
      report: { delivery: string } | null;
    };
  };

  test.each([
    ['grant-closed', { armed: 0, moved: 0, cancels: 0, fenced: 1 }, undefined],
    ['grant-stopped', { armed: 0, moved: 0, cancels: 0, fenced: 1 }, undefined],
    ['grant-live', { armed: 1, ended: 1, moved: 1, cancels: 0, fenced: 1 }, undefined],
    // A sender that refused never armed the supervisor, so no cancel may reach the app.
    ['refuses', { armed: 0, cancels: 0, fenced: 1 }, 'none'],
    ['takes-it-back', { armed: 1, ended: 1, cancels: 0, fenced: 1 }, 'none'],
    ['second-completes', { armed: 1, ended: 1, cancels: 0, fenced: 1 }, 'complete'],
    ['second-dies', { armed: 1, ended: 0, cancels: 1, fenced: 1 }, undefined],
    ['completes', { armed: 1, ended: 1, cancels: 0, fenced: 1 }, 'complete'],
    ['dies-after-lift', { armed: 1, ended: 1, cancels: 0, fenced: 1 }, undefined],
    ['dies-with-finger', { armed: 1, ended: 0, timedOut: 0, cancels: 1, fenced: 1 }, undefined],
    ['hangs-before-touch', { armed: 0, timedOut: 1, cancels: 0, fenced: 1 }, undefined],
    ['stops', { stopped: 1, ended: 1, cancels: 0, fenced: 1 }, 'cancelled'],
    ['stops-by-signal', { stopped: 1, ended: 1, cancels: 0, fenced: 1 }, 'cancelled'],
    ['stops-with-data', { stopped: 1, ended: 1, cancels: 0, fenced: 1 }, 'cancelled'],
    ['reports-then-lingers', { ended: 1, cancels: 0, fenced: 1 }, 'complete'],
  ] as const)('a sender that %s', async (sender, expected, delivery) => {
    const result = await supervise(sender);
    for (const [name, value] of Object.entries(expected)) assert.equal(result[name], value, name);
    assert.equal(result.report?.delivery, delivery);
  });

  test.each(['hangs-with-finger', 'suspended-with-finger'])(
    'a sender that %s is gone before the one cancel, and moves no more',
    async (sender) => {
      const result = await supervise(sender);
      assert.deepEqual(
        [result.timedOut, result.fenced, result.cancels, result.after],
        [1, 1, 1, 0],
      );
      assert.equal(result.moved, sender === 'hangs-with-finger' ? 1 : 0);
      assert.ok(result.tookMs! < 2_000, `${result.tookMs} ms`);
    },
  );

  test('a process that is not our child is never signalled', async () => {
    const result = await supervise('stranger');
    assert.deepEqual([result.strangerLives, result.fenced, result.cancels], [1, 0, 0]);
  });

  test('no cancel is sent while the end of an armed sender is unproven', async () => {
    const result = await supervise('stranger-with-finger');
    assert.deepEqual([result.armed, result.ended, result.fenced, result.cancels], [1, 0, 0, 0]);
  });
});
