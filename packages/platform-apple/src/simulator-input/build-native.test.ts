import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import {
  SIMULATOR_INPUT_BUILD_MS,
  SIMULATOR_INPUT_SOURCES,
  simulatorInputCompileArgs,
} from './build.ts';

const ROOT = path.resolve(import.meta.dirname, '../../../../apple/simulator-input');
const HOOK_MS = 3 * SIMULATOR_INPUT_BUILD_MS;

async function compile(args: readonly string[]): Promise<void> {
  const built = await runCmd('xcrun', [...args], {
    allowFailure: true,
    timeoutMs: SIMULATOR_INPUT_BUILD_MS,
  });
  assert.equal(built.exitCode, 0, built.stderr);
}

/** Compiles for macOS and never touches a simulator. */
function fixtureArgs(name: string, binary: string): string[] {
  const source = path.join(import.meta.dirname, 'fixtures', `${name}.c`);
  // prettier-ignore
  return ['--sdk', 'macosx', 'clang', '-std=gnu17', '-Wall', '-Wextra', '-Werror', '-I', ROOT, source, '-o', binary];
}

describe.skipIf(process.platform !== 'darwin')('native simulator input', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtempForTest('simulator-input-');
    await compile(fixtureArgs('supervisor', path.join(dir, 'supervisor')));
    await compile(fixtureArgs('contact', path.join(dir, 'contact')));
  }, HOOK_MS);
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test(
    'the helper compiles without a warning, and its cache key covers every source',
    async () => {
      const architecture = process.arch === 'arm64' ? 'arm64' : 'x86_64';
      const binary = path.join(dir, 'simulator-input');
      await compile([
        ...simulatorInputCompileArgs({ architecture, root: ROOT, binary }),
        '-Werror',
      ]);
      assert.ok(readFileSync(binary).includes('com.apple.backboardd.touchDeliveryObservation'));
      assert.deepEqual(
        [...(await readdir(ROOT)), '../native-ax/WebEditorHit.h'].sort(),
        [...SIMULATOR_INPUT_SOURCES].sort(),
      );
    },
    SIMULATOR_INPUT_BUILD_MS,
  );

  test('the timing rules hold', async () => {
    const checked = await runCmd(path.join(dir, 'contact'), [], {
      allowFailure: true,
      timeoutMs: 5_000,
    });
    assert.equal(checked.exitCode, 0, checked.stderr);
  });

  test(
    'the helper verifies permission subjects, touchscreen ownership and separate delivery and foreground PIDs',
    async () => {
      const binary = path.join(dir, 'delivery');
      await compile([
        '--sdk',
        'macosx',
        'clang',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-fobjc-arc',
        '-framework',
        'Foundation',
        '-framework',
        'CoreGraphics',
        '-I',
        ROOT,
        path.join(import.meta.dirname, 'fixtures', 'delivery.m'),
        '-o',
        binary,
      ]);
      await runCmd(binary, [], { timeoutMs: 10000 });
    },
    HOOK_MS,
  );

  const supervise = async (sender: string) => {
    const run = await runCmd(path.join(dir, 'supervisor'), [sender], { timeoutMs: 10_000 });
    return JSON.parse(run.stdout) as Record<string, number> & {
      report: { delivery: string } | null;
    };
  };

  test.each([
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
