import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildReplayTestSourceDiscovery } from '../session-test-source-discovery.ts';
import { mkdtempForTestSync } from '../../tmp-dir.fixtures.ts';
import {
  maestroScriptSourceBundleFor,
  replayScriptSourceBundleFor,
} from '../../replay-script-source.fixtures.ts';

// #1478 P3b: the daemon adapter's inspection capability. #1802 moved expansion and file reading
// to the caller, so what is left here is exactly format routing plus per-engine manifest
// inspection over the script sources the request carried — traversal order is pinned beside the
// caller-side discovery, scheduler filtering policy in the replay-test package. #3377: the
// backend-formatted half reaches the engine through the backend registry, so the builder resolves
// that backend once before the discovery thunk runs.
async function inspect(files: string[], replayBackend?: string) {
  const bundles = await Promise.all(
    files.map(async (filePath) =>
      replayBackend === 'maestro'
        ? await maestroScriptSourceBundleFor(filePath)
        : replayScriptSourceBundleFor(filePath),
    ),
  );
  return (await buildReplayTestSourceDiscovery(bundles, replayBackend))();
}

test('replay-test source inspection tags a Maestro flow caller-bound and carries its name', async () => {
  const root = mkdtempForTestSync('agent-device-test-inspect-maestro-');
  const flowPath = path.join(root, '01-flow.yaml');
  fs.writeFileSync(flowPath, 'appId: demo\nname: Bottom Tabs - Dynamic\n---\n- launchApp\n');

  const [entry] = await inspect([flowPath], 'maestro');

  assert.equal(entry?.path, flowPath);
  assert.equal(entry?.manifest.device.platform.kind, 'caller-bound');
  assert.equal(entry?.manifest.title, 'Bottom Tabs - Dynamic');
});

test('replay-test source inspection leaves a native .ad without metadata unspecified', async () => {
  const root = mkdtempForTestSync('agent-device-test-inspect-native-');
  const scriptPath = path.join(root, '03-flow.ad');
  fs.writeFileSync(scriptPath, 'open "Demo"\n');

  // Maestro mode routes by extension: a native source in a Maestro suite is still native, so it
  // declares no platform rather than inheriting the invocation's.
  const [entry] = await inspect([scriptPath], 'maestro');

  assert.equal(entry?.manifest.device.platform.kind, 'unspecified');
  assert.equal(entry?.manifest.title, undefined);
});

test('a malformed suite header identifies the failing source, field and line', async () => {
  const valid = '/suite/login.ad';
  const invalid = '/suite/checkout.ad';
  const discover = await buildReplayTestSourceDiscovery(
    [
      { entry: valid, files: { [valid]: 'context timeout=4000' } },
      { entry: invalid, files: { [invalid]: '# checkout\ncontext timeout=30s' } },
    ],
    undefined,
  );

  assert.throws(discover, {
    code: 'INVALID_ARGS',
    message: /^\/suite\/checkout\.ad: Invalid context timeout on line 2\./,
  });
});

test('replay-test source inspection reads declared platform, target and attempt defaults', async () => {
  const root = mkdtempForTestSync('agent-device-test-inspect-metadata-');
  const scriptPath = path.join(root, 'flow.ad');
  fs.writeFileSync(
    scriptPath,
    ['context platform=ios target=mobile timeout=4000 retries=2', 'open "Demo"', ''].join('\n'),
  );

  const [entry] = await inspect([scriptPath]);

  assert.deepEqual(entry?.manifest.device, {
    platform: { kind: 'declared', value: 'ios' },
    target: 'mobile',
  });
  assert.deepEqual(entry?.manifest.attemptDefaults, { timeoutMs: 4000, retries: 2 });
});

test('replay-test source inspection returns shipped yaml when the entry path is not on disk', async () => {
  const flowPath = '/client-only/missing/01-flow.yaml';
  const yaml = 'appId: demo\nname: Remote Flow\n---\n- launchApp\n';

  const [entry] = (
    await buildReplayTestSourceDiscovery(
      [{ entry: flowPath, files: { [flowPath]: yaml } }],
      'maestro',
    )
  )();

  assert.equal(entry?.path, flowPath);
  assert.equal(entry?.sourceText, yaml);
  assert.equal(entry?.manifest.title, 'Remote Flow');
});

test('replay-test source inspection keeps the order the caller discovered', async () => {
  const root = mkdtempForTestSync('agent-device-test-inspect-order-');
  const second = path.join(root, '02-second.ad');
  const first = path.join(root, '01-first.ad');
  fs.writeFileSync(first, 'open "First"\n');
  fs.writeFileSync(second, 'open "Second"\n');

  assert.deepEqual(
    (await inspect([second, first])).map((entry) => path.basename(entry.path)),
    ['02-second.ad', '01-first.ad'],
  );
});
