import assert from 'node:assert/strict';
import path from 'node:path';
import { beforeAll, describe, test } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import { BUILD_TIMEOUT_MS } from '../snapshot-source/cache.ts';
import { createSnapshotBridgeDescribeRequest } from '../snapshot-source/protocol.ts';
import { buildNativeAxCompileArgv } from './build.ts';
import { createNativeAxHitTestRequest } from './hit-test.ts';

const appleRoot = path.resolve(import.meta.dirname, '../../../../apple');
const target = { requestId: 'r1', pid: 7, generation: 'g1' } as const;
const describeRequest = createSnapshotBridgeDescribeRequest({
  ...target,
  maxDepth: 128,
  maxNodes: 100,
  maxDurationMs: 2_000,
  maxResponseBytes: 65_536,
});
const hitRequest = createNativeAxHitTestRequest({
  ...target,
  point: { x: 80, y: 147 },
  maxDurationMs: 2_000,
});

describe.skipIf(process.platform !== 'darwin')('native AX reader', () => {
  let binary: string;

  beforeAll(async () => {
    const directory = await mkdtempForTest('native-ax-');
    binary = path.join(directory, 'native-client');
    const host = runCmd(
      'xcrun',
      [
        '--sdk',
        'macosx',
        'clang',
        '-fobjc-arc',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-DAGENT_DEVICE_NATIVE_AX=1',
        '-Ddlopen=fixtureDlopen',
        '-Ddlsym=fixtureDlsym',
        '-framework',
        'Foundation',
        '-framework',
        'CoreGraphics',
        '-I',
        path.join(appleRoot, 'snapshot-bridge'),
        '-I',
        path.join(appleRoot, 'native-ax'),
        ...['SnapshotBridgeCapture.m', 'SnapshotBridgeSurfaceHosts.m'].map((source) =>
          path.join(appleRoot, 'snapshot-bridge', source),
        ),
        ...['NativeAxClient.m', 'NativeAxRuntime.m', 'NativeAxRequest.m'].map((source) =>
          path.join(appleRoot, 'native-ax', source),
        ),
        path.join(import.meta.dirname, 'fixtures/native-client.m'),
        '-o',
        binary,
      ],
      { allowFailure: true, timeoutMs: BUILD_TIMEOUT_MS },
    );
    const architecture = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    const guest = runCmd(
      'xcrun',
      [
        ...buildNativeAxCompileArgv({
          architecture,
          appleRoot,
          outputPath: path.join(directory, 'guest'),
        }),
        '-Werror',
      ],
      { allowFailure: true, timeoutMs: BUILD_TIMEOUT_MS },
    );
    for (const compiled of await Promise.all([host, guest])) {
      assert.equal(compiled.exitCode, 0, compiled.stderr);
    }
  }, BUILD_TIMEOUT_MS + 30_000);

  async function ask(scenario: string, request: unknown) {
    const result = await runCmd(binary, [scenario, JSON.stringify(request)], { timeoutMs: 5_000 });
    return JSON.parse(result.stdout);
  }

  test('reads the tree as the automation client and opens no XCTest image', async () => {
    const { response, openedXCTestImage } = await ask('stable', describeRequest);
    assert.equal(response.ok, true);
    assert.deepEqual(response.tree, {
      XC_kAXXCAttributeElementType: 'UIButton',
      XC_kAXXCAttributeLabel: 'Plain',
      XC_kAXXCAttributeTraits: '1',
      XC_kAXXCAttributeChildren: [],
    });
    assert.equal(openedXCTestImage, false);
  });

  test('retries a rejected depth through the bridge recovery', async () => {
    const { response, snapshotReads } = await ask('rejected-once', describeRequest);
    assert.equal(response.ok, true);
    assert.equal(response.recovery.rejected, 1);
    assert.equal(snapshotReads, 2);
  });

  test('serves a tree when the runtime has no placeholder attribute', async () => {
    assert.equal((await ask('no-placeholder', describeRequest)).response.ok, true);
  });

  test.each([
    ['covered', 'foreground-owner-unverified'],
    ['timeout', 'application-timeout'],
    ['cannot-complete', 'application-server-unavailable'],
    ['empty', 'application-server-unavailable'],
    ['no-runtime', 'runtime-unavailable'],
  ])('refuses a describe when %s', async (scenario, code) => {
    const { response } = await ask(scenario, describeRequest);
    assert.equal(response.ok, false);
    assert.equal(response.error_code, code);
  });

  test.each([
    ['stable', 7],
    ['other-process', 99],
  ])('names the process of the hit element: %s', async (scenario, pid) => {
    const { response } = await ask(scenario, hitRequest);
    assert.equal(response.pid, 7);
    assert.equal(response.hit.pid, pid);
    assert.equal(response.hit.node.XC_kAXXCAttributeLabel, 'Plain');
  });

  test('answers a null hit where accessibility has no element', async () => {
    const { response } = await ask('no-element', hitRequest);
    assert.equal(response.ok, true);
    assert.equal(response.hit, null);
  });

  test.each(['covered', 'covered-during-hit'])('refuses a hit when %s', async (scenario) => {
    const { response } = await ask(scenario, hitRequest);
    assert.equal(response.ok, false);
    assert.equal(response.error_code, 'foreground-owner-changed');
  });

  test.each([{ x: true }, { y: '1' }, { pid: 0 }, { generation: '' }, { maxDurationMs: 0 }])(
    'refuses a malformed hit request: %j',
    async (change) => {
      const { response } = await ask('stable', { ...hitRequest, ...change });
      assert.equal(response.error_code, 'hit-test-invalid');
    },
  );
});
