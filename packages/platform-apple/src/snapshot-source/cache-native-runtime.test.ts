import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, test } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import { buildSnapshotBridgeCompileArgv, BUILD_TIMEOUT_MS } from './cache.ts';
import { createSnapshotSourceDeadline, remainingSnapshotSourceMs } from './deadline.ts';

// The host bridge compile is budgeted from a deadline sized to production's build ceiling, not a
// stricter warm-host constant, so a cold runner's first `xcrun` (signature-scan stall plus clang)
// is not tripped before the compile finishes (#2439). The hook budget leaves headroom beyond that.
const COMPILE_HOOK_TIMEOUT_MS = BUILD_TIMEOUT_MS + 30_000;

async function compileSnapshotBridgeFixture(clangArgs: readonly string[]): Promise<void> {
  const deadline = createSnapshotSourceDeadline(BUILD_TIMEOUT_MS, undefined);
  const compiled = await runCmd('xcrun', [...clangArgs], {
    allowFailure: true,
    timeoutMs: remainingSnapshotSourceMs(deadline, 'native-build-deadline'),
  });
  assert.equal(compiled.exitCode, 0, compiled.stderr);
}

describe.skipIf(process.platform !== 'darwin')('native snapshot capture', () => {
  let binary: string;
  beforeAll(async () => {
    binary = path.join(await mkdtempForTest('snapshot-foreground-'), 'foreground-owner');
    const nativeRoot = path.resolve(import.meta.dirname, '../../../../apple/snapshot-bridge');
    await compileSnapshotBridgeFixture([
      '--sdk',
      'macosx',
      'clang',
      '-fobjc-arc',
      '-Ddlopen=fixtureDlopen',
      '-Ddlsym=fixtureDlsym',
      '-Dobjc_lookUpClass=fixtureLookUpClass',
      '-framework',
      'Foundation',
      '-framework',
      'CoreGraphics',
      '-I',
      nativeRoot,
      path.join(nativeRoot, 'SnapshotBridgeRuntime.m'),
      path.join(nativeRoot, 'SnapshotBridgeCapture.m'),
      path.join(import.meta.dirname, 'fixtures/foreground-owner.m'),
      '-o',
      binary,
    ]);
  }, COMPILE_HOOK_TIMEOUT_MS);

  test.each([
    'stable',
    'hit-foreign',
    'hit-panels',
    'hit-unknown',
    'hit-lost',
    'hit-turn',
    'hit-no-ref',
    'hit-empty',
    'hit-none',
    'hit-touch-direct',
    'hit-touch-unavailable',
    'hit-touch-error',
    'hit-touch-null',
    'hit-touch-cover',
    'hit-touch-foreign',
    'hit-touch-cycle',
    'hit-touch-switch',
    'hit-touch-switch-other',
    'hit-touch-switch-unidentified',
    'hit-touch-switch-ambiguous',
    'hit-touch-switch-sole',
    'hit-touch-switch-label-mismatch',
    'hit-touch-switch-button',
    'hit-touch-switch-labelled',
    'hit-touch-switch-identified',
    'hit-touch-switch-foreign',
    'hit-rot0',
    'hit-rot90',
    'hit-rot270',

    'client-enabled',
    'client-disabled',
    'client-missing',
    'client-attribute-missing',
    'full-screen',
    'windowed',
    'duo-unfolded',
    'duo-proof-unfolded',
    'duo-landscape',
    'duo-split-pane',
    'duo-turned-landscape',
    'duo-turned-split-pane',
    'duo-turned-upright-window',
    'duo-turns-during-read',
    'duo-turned-landscape-during-read',
    'duo-split',
    'duo-offset',
    'duo-opening',
    'duo-dark',
    'duo-unmeasured',
    'duo-unscaled',
    'duo-one-panel',
    'duo-folds-during-read',
    'duo-folded-after-read',
    'duo-folded-at-final-proof',
    'wide-duo-folded-continuation',
    'duo-proof-unfolds-during-read',
    'panels-measured',
    'panels-orientation:rot90',
    'panels-orientation:rot270',
    'panels-orientation:rot180',
    'panels-orientation:none',
    'panels-orientation:number',
    'panels-orientation:sideways',
    'panels-stale-orientation',
    'panels-no-class:CADisplay',
    'panels-no-class:BLSDisplayReference',
    'panels-no-class:BLSBacklight',
    'panels-no-selector:CADisplay',
    'panels-no-selector:BLSBacklight',
    'panels-unlisted',
    'panels-none',
    'panels-none-built-in',
    'panels-unknown-power',
    'panels-no-size',
    'panels-no-identity',
    'proof-full-screen',
    'proof-unmeasured',
    'proof-geometry-lost',
    'wide-proof-windowed-continuation',
    'proof-dimming',
    'keyboard-hidden-input',
    'keyboard-hidden-input-duo',
    'keyboard-focused-input',
    'keyboard-no-responder',
    'keyboard-cut-tree',
    'keyboard-hidden-input-proof',
    'owner-lost-failed-read',
    'owner-lost-before-dimming',
    'identity',
    'request-budget',
    'runtime-budget',
    'api-depth-0',
    'api-depth-unknown',
    'api-depth-1',
    'api-depth-4',
    'api-depth-128',
    'rejected',
    'wide-nodes',
    'wide-exact',
    'wide-tree-children',
    'wide-continuation',
    'zero-depth',
    'siblings-same-element',
    'siblings-distinct-elements',
    'siblings-no-element',
    'siblings-null-element',
    'siblings-changed-content',
    'siblings-changed-and-back',
    'siblings-changed-descendants',
    'siblings-two-parents',
    'covered',
    'zero-pid',
    'changed',
    'missing',
    'malformed',
    'depth-recovery',
    'depth-timeout',
    'depth-missing-element',
    'depth-null-element',
    'depth-missing-count',
    'depth-invalid-count',
    'depth-fractional-count',
    'depth-nan-count',
    'depth-negative-count',
    'depth-continuation-count',
    'depth-incomplete',
    'depth-malformed-continuation',
    'depth-bound',
    'depth-nodes',
    'depth-owner-change',
    'unavailable',
  ])('snapshot capture enforces %s', async (scenario) => {
    const result = await runCmd(binary, [scenario], { allowFailure: true, timeoutMs: 5_000 });
    assert.equal(result.exitCode, 0, result.stderr);
  });
});

const recoveryFixturePath = path.resolve(
  import.meta.dirname,
  '../../../../contracts/fixtures/ios-ax-recovery-conformance.json',
);
const recoveryFixture = JSON.parse(readFileSync(recoveryFixturePath, 'utf8')) as {
  version: number;
  recoveryCases: readonly { name: string }[];
};

// #2796: the production compile drops -Werror so a stale toolchain warning cannot fail a build; this
// is the gate that keeps a new SnapshotBridge*.m warning from passing CI unnoticed. It runs the
// production argv (`buildSnapshotBridgeCompileArgv`) against the real iphonesimulator SDK with
// -Werror appended, so a warning fails here instead of nowhere.
describe.skipIf(process.platform !== 'darwin')('bridge warning gate', () => {
  // The compile runs in beforeAll, not in the test body: it is a real clang invocation (see the
  // unit slow-test budget in scripts/vitest-slow-test-reporter.ts), and this file's other describe blocks
  // already keep their compiles out of test-case wall time the same way.
  let compiled: { exitCode: number; stderr: string };
  beforeAll(async () => {
    const nativeRoot = path.resolve(import.meta.dirname, '../../../../apple/snapshot-bridge');
    const binary = path.join(await mkdtempForTest('snapshot-bridge-werror-'), 'snapshot-bridge');
    const architecture = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const argv = buildSnapshotBridgeCompileArgv({
      architecture,
      sourceRoot: nativeRoot,
      outputPath: binary,
    });
    compiled = await runCmd('xcrun', [...argv, '-Werror'], {
      allowFailure: true,
      timeoutMs: BUILD_TIMEOUT_MS,
    });
  }, COMPILE_HOOK_TIMEOUT_MS);

  test('the production bridge argv compiles clean under -Werror', () => {
    assert.equal(compiled.exitCode, 0, compiled.stderr);
  });
});

describe.skipIf(process.platform !== 'darwin')(
  'shared AX recovery conformance (host bridge)',
  () => {
    let binary: string;
    beforeAll(async () => {
      binary = path.join(await mkdtempForTest('snapshot-recovery-'), 'recovery-conformance');
      const nativeRoot = path.resolve(import.meta.dirname, '../../../../apple/snapshot-bridge');
      await compileSnapshotBridgeFixture([
        '--sdk',
        'macosx',
        'clang',
        '-fobjc-arc',
        '-framework',
        'Foundation',
        '-I',
        nativeRoot,
        path.join(nativeRoot, 'SnapshotBridgeCapture.m'),
        path.join(import.meta.dirname, 'fixtures/recovery-conformance.m'),
        '-o',
        binary,
      ]);
    }, COMPILE_HOOK_TIMEOUT_MS);

    assert.equal(recoveryFixture.version, 1);
    test.each(recoveryFixture.recoveryCases.map((recoveryCase) => recoveryCase.name))(
      'host bridge recovery matches the shared fixture: %s',
      async (name) => {
        const result = await runCmd(binary, [recoveryFixturePath, name], {
          allowFailure: true,
          timeoutMs: 5_000,
        });
        assert.equal(result.exitCode, 0, result.stderr);
      },
    );
  },
);

describe.skipIf(process.platform !== 'darwin')('native listener readiness', () => {
  let binary: string;
  let root: string;
  beforeAll(async () => {
    root = await mkdtempForTest('snapshot-ready-');
    binary = path.join(root, 'readiness');
    const nativeRoot = path.resolve(import.meta.dirname, '../../../../apple/snapshot-bridge');
    await compileSnapshotBridgeFixture([
      '--sdk',
      'macosx',
      'clang',
      '-fobjc-arc',
      '-framework',
      'Foundation',
      '-framework',
      'CoreGraphics',
      '-I',
      nativeRoot,
      path.join(nativeRoot, 'SnapshotBridgeRuntime.m'),
      path.join(nativeRoot, 'SnapshotBridgeCapture.m'),
      path.join(nativeRoot, 'SnapshotBridgeRequest.m'),
      path.join(nativeRoot, 'SnapshotBridgeSurfaceHosts.m'),
      path.join(import.meta.dirname, 'fixtures/readiness.m'),
      '-o',
      binary,
    ]);
  }, COMPILE_HOOK_TIMEOUT_MS);
  test.each(['success', 'failure'])(
    'initialization %s precedes socket readiness',
    async (scenario) => {
      const result = await runCmd(binary, [scenario, path.join(root, scenario + '.sock')], {
        allowFailure: true,
        timeoutMs: 5000,
      });
      assert.equal(result.exitCode, 0, result.stderr);
    },
  );
});
