import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readdir, rm, symlink } from 'node:fs/promises';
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
function fixtureArgs(binary: string): string[] {
  const source = path.join(import.meta.dirname, 'fixtures', 'contact.c');
  // prettier-ignore
  return ['--sdk', 'macosx', 'clang', '-std=gnu17', '-Wall', '-Wextra', '-Werror', '-I', ROOT, source, '-o', binary];
}

test('the linker receives the entitlement path as a single argument', () => {
  const root = path.join('checkout, with spaces', 'simulator-input');
  const args = simulatorInputCompileArgs({ architecture: 'arm64', root, binary: 'sender' });
  assert.deepEqual(
    args.flatMap((arg, index) => (arg === '-Xlinker' ? [args[index + 1]] : [])),
    ['-sectcreate', '__TEXT', '__entitlements', path.join(root, 'Entitlements.plist')],
  );
  assert.ok(args.includes(path.join(root, 'SimulatorInput.m')));
});

describe.skipIf(process.platform !== 'darwin')('native simulator input', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtempForTest('simulator-input-');
    await compile(fixtureArgs(path.join(dir, 'contact')));
  }, HOOK_MS);
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test(
    'the helper compiles without a warning, and its cache key covers every source',
    async () => {
      const architecture = process.arch === 'arm64' ? 'arm64' : 'x86_64';
      const binary = path.join(dir, 'simulator-input');
      const root = path.join(dir, 'source, with spaces');
      await symlink(ROOT, root, 'dir');
      await compile([...simulatorInputCompileArgs({ architecture, root, binary }), '-Werror']);
      assert.ok(readFileSync(binary).includes('com.apple.backboardd.touchDeliveryObservation'));
      assert.deepEqual((await readdir(ROOT)).sort(), [...SIMULATOR_INPUT_SOURCES].sort());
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
    'the helper verifies touchscreen ownership, rotation and app delivery',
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
});
