import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as bounds from '@agent-device/kernel/bounds';
import { readSnapshotScreenReaderOrderEvidence } from '@agent-device/contracts/snapshot-private-evidence';
import './test-utils/android-host-test-setup.ts';
import {
  androidSnapshotPublicationInput,
  androidSnapshotViewportFromHelperMetadata,
} from '../snapshot-capture.ts';
import { openDisplayDensityScope } from '@agent-device/host-kit/display-density-scope';
import { withAndroidAdbProvider } from '../adb-executor.ts';
import { snapshotAndroid } from '../snapshot.ts';
import { readAndroidTextAtPoint } from '../fill-verification.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import type { AndroidAdbExecutor } from '../snapshot-helper.ts';
import {
  androidSnapshotQualityDevice as device,
  androidSnapshotQualityHelperArtifact as helperArtifact,
} from './snapshot-quality-fixtures.ts';
import { trustedInstalledSnapshotHelperResult } from './test-utils/android-snapshot-helper.ts';

const SCREEN_XML = '<hierarchy><node text="row" bounds="[0,0][1080,200]" /></hierarchy>';

beforeEach(async () => {
  await resetAndroidSnapshotHelperSessions();
  resetAndroidSnapshotHelperInstallCache();
});

afterEach(async () => {
  await resetAndroidSnapshotHelperSessions();
});

test('recovery and presentation decode each node once per fresh capture', async ({
  onTestFinished,
}) => {
  const reads = vi.spyOn(bounds, 'parseBounds');
  onTestFinished(() => reads.mockRestore());
  const rect = '[0,0][1080,200]';
  for (const [index, label] of ['row', 'changed'].entries()) {
    const capture = await snapshotAndroid(device, {
      helperAdb: helperAdbServing({}, SCREEN_XML.replace('row', label)),
      helperArtifact,
    });
    expect(capture.nodes.map((node) => node.label)).toContain(label);
    expect(reads.mock.calls.filter(([value]) => value === rect)).toHaveLength(index + 1);
  }
});

test('reading an editable field reuses the bounds from that helper reply', async ({
  onTestFinished,
}) => {
  const reads = vi.spyOn(bounds, 'parseBounds');
  onTestFinished(() => reads.mockRestore());
  const xml =
    '<hierarchy><node class="android.widget.EditText" editable="true" text="A &amp; B" bounds="[10,10][90,90]" /></hierarchy>';
  const value = await withAndroidAdbProvider(
    { exec: helperAdbServing({}, xml), snapshotHelperArtifact: helperArtifact },
    { serial: device.id },
    () => readAndroidTextAtPoint(device, 40, 40),
  );
  expect(value).toBe('A & B');
  expect(reads.mock.calls.filter(([value]) => value === '[10,10][90,90]')).toHaveLength(1);
});

function helperAdbServing(
  display: { width?: number; height?: number } = {},
  xml: string = SCREEN_XML,
  counts: { windowCount: number; nodeCount: number } = { windowCount: 1, nodeCount: 1 },
  resultLines: readonly string[] = [],
  pixelDensity: string | null = '2.625',
): AndroidAdbExecutor {
  const displayKeys =
    display.width !== undefined && display.height !== undefined
      ? [
          `INSTRUMENTATION_RESULT: displayWidth=${display.width}`,
          `INSTRUMENTATION_RESULT: displayHeight=${display.height}`,
        ]
      : [];
  const stdout = [
    'INSTRUMENTATION_STATUS: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_STATUS: helperApiVersion=1',
    'INSTRUMENTATION_STATUS: outputFormat=uiautomator-xml',
    'INSTRUMENTATION_STATUS: chunkIndex=0',
    'INSTRUMENTATION_STATUS: chunkCount=1',
    `INSTRUMENTATION_STATUS: payloadBase64=${Buffer.from(xml, 'utf8').toString('base64')}`,
    'INSTRUMENTATION_STATUS_CODE: 1',
    'INSTRUMENTATION_RESULT: agentDeviceProtocol=android-snapshot-helper-v1',
    'INSTRUMENTATION_RESULT: helperApiVersion=1',
    'INSTRUMENTATION_RESULT: ok=true',
    'INSTRUMENTATION_RESULT: outputFormat=uiautomator-xml',
    'INSTRUMENTATION_RESULT: waitForIdleTimeoutMs=0',
    'INSTRUMENTATION_RESULT: timeoutMs=8000',
    'INSTRUMENTATION_RESULT: maxDepth=128',
    'INSTRUMENTATION_RESULT: maxNodes=5000',
    'INSTRUMENTATION_RESULT: rootPresent=true',
    'INSTRUMENTATION_RESULT: captureMode=interactive-windows',
    `INSTRUMENTATION_RESULT: windowCount=${counts.windowCount}`,
    `INSTRUMENTATION_RESULT: nodeCount=${counts.nodeCount}`,
    'INSTRUMENTATION_RESULT: truncated=false',
    'INSTRUMENTATION_RESULT: elapsedMs=12',
    ...(pixelDensity === null ? [] : [`INSTRUMENTATION_RESULT: pixelDensity=${pixelDensity}`]),
    ...displayKeys,
    ...resultLines,
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
  return async (args) => {
    const installedHelper = trustedInstalledSnapshotHelperResult(args);
    if (installedHelper) return installedHelper;
    if (args.includes('instrument')) {
      return { exitCode: 0, stdout, stderr: '' };
    }
    throw new Error(`unexpected helper adb args: ${args.join(' ')}`);
  };
}

// #3182: the published viewport comes from the display the helper measured, not from the tree, so a
// capture with content and a capture of an empty screen answer the same question.
test('snapshotAndroid publishes the display the helper measured (#3182)', async () => {
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing({ width: 1080, height: 2400 }),
    helperArtifact,
  });

  assert.deepEqual(capture.viewport, { width: 1080, height: 2400 });
  // The response publishes the fact once. The raw display pair stays on the helper transport and the
  // backend metadata the response carries, so a consumer cannot read two copies of it.
  assert.equal(
    'displayWidth' in (capture.androidSnapshot as Record<string, unknown>),
    false,
    'the backend metadata carries no second copy of the display read',
  );
});

test('each helper capture records its density, and one without a density records none', async () => {
  const captured = { ...device, id: 'emulator-density-capture' };
  const densities = openDisplayDensityScope();

  await densities.run(
    async () => await snapshotAndroid(captured, { helperAdb: helperAdbServing(), helperArtifact }),
  );
  assert.equal(densities.measured(captured.id), 2.625);

  await densities.run(
    async () =>
      await snapshotAndroid(captured, {
        helperAdb: helperAdbServing({}, SCREEN_XML, { windowCount: 1, nodeCount: 1 }, [], null),
        helperArtifact,
      }),
  );
  assert.equal(densities.measured(captured.id), undefined);
});

test('a helper reply whose tree is rejected still records the density it measured', async () => {
  const rejected = { ...device, id: 'emulator-density-rejected' };
  const densities = openDisplayDensityScope();

  await expect(
    densities.run(
      async () =>
        await snapshotAndroid(rejected, {
          helperAdb: helperAdbServing(
            {},
            '<?xml version="1.0"?><hierarchy rotation="0"></hierarchy>',
            { windowCount: 0, nodeCount: 0 },
            ['INSTRUMENTATION_RESULT: rootPresent=false'],
            '3',
          ),
          helperArtifact,
          transient: { settleBy: Date.now() },
        }),
    ),
  ).rejects.toThrow();
  assert.equal(densities.measured(rejected.id), 3);
});

test('the Android viewport survives the publication adapter into the daemon capture (#3182)', async () => {
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing({ width: 1080, height: 2400 }),
    helperArtifact,
  });

  assert.deepEqual(androidSnapshotPublicationInput(capture).viewport, {
    width: 1080,
    height: 2400,
  });
});

test('a helper with no display read leaves the Android viewport absent, never zero (#3182)', async () => {
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing(),
    helperArtifact,
  });

  assert.equal(capture.viewport, undefined);
  assert.equal('viewport' in capture, false, 'absent is not the same as an empty box');
});

// The consequence the display read buys: the box is a property of the device, so the capture that
// reports nothing about the tree can still report the screen its (absent) bounds belonged to.
test('a presentation-failed Android capture still publishes the display it read (#3182)', async () => {
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing({ width: 1080, height: 2400 }),
    helperArtifact,
    androidPresentation: { deadlineAtMs: 100, now: () => 100 },
  });

  assert.deepEqual(capture.nodes, [], 'the projection was discarded');
  assert.deepEqual(capture.viewport, { width: 1080, height: 2400 });
});

test('androidSnapshotViewportFromHelperMetadata refuses an unusable display read (#3182)', () => {
  assert.deepEqual(
    androidSnapshotViewportFromHelperMetadata({
      outputFormat: 'uiautomator-xml',
      displayWidth: 1080,
      displayHeight: 2400,
    }),
    { width: 1080, height: 2400 },
  );
  for (const unusable of [
    {},
    { displayWidth: 0, displayHeight: 2400 },
    { displayWidth: 1080, displayHeight: 0 },
    { displayWidth: -1, displayHeight: 2400 },
    { displayWidth: Number.NaN, displayHeight: 2400 },
    { displayWidth: Number.POSITIVE_INFINITY, displayHeight: 2400 },
  ]) {
    assert.equal(
      androidSnapshotViewportFromHelperMetadata({ outputFormat: 'uiautomator-xml', ...unusable }),
      undefined,
      JSON.stringify(unusable),
    );
  }
});

// The consumer this issue came from takes the extent of all rects as the screen. A display read
// answers that question without the tree, so a capture whose nodes carry no bounds at all still
// names the box those bounds would be measured in.
test('an Android capture with geometry-free nodes still publishes the display it read (#3182)', async () => {
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing(
      { width: 1080, height: 2400 },
      '<hierarchy><node text="row" /></hierarchy>',
    ),
    helperArtifact,
  });

  assert.deepEqual(capture.viewport, { width: 1080, height: 2400 });
  assert.equal(
    capture.nodes.every((node) => node.rect === undefined),
    true,
    'the tree really carries no geometry',
  );
});

test('the Android keyboard band survives the publication adapter into the daemon capture', async () => {
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing(
      { width: 1080, height: 2400 },
      [
        '<hierarchy>',
        '<node window-index="0" window-type="2" window-bounds="[0,1500][1080,2400]" class="android.widget.FrameLayout" package="com.google.android.inputmethod.latin" bounds="[0,1500][1080,2400]" />',
        '<node window-index="1" window-type="1" window-active="true" window-bounds="[0,0][1080,2400]" class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,2400]"><node text="Name" package="com.example" bounds="[0,0][1080,200]" /><node text="Email" package="com.example" bounds="[0,200][1080,400]" /></node>',
        '</hierarchy>',
      ].join(''),
      { windowCount: 2, nodeCount: 4 },
    ),
    helperArtifact,
  });

  assert.deepEqual(androidSnapshotPublicationInput(capture).keyboard, {
    kind: 'visible',
    frame: { x: 0, y: 1500, width: 1080, height: 900 },
    treeBound: true,
  });
});

test('an input method window the helper could not read makes the published keyboard unmeasurable', async () => {
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing(
      { width: 1080, height: 2400 },
      [
        '<hierarchy>',
        '<node window-index="0" window-type="1" window-active="true" window-bounds="[0,0][1080,2400]" class="android.widget.FrameLayout" package="com.example" bounds="[0,0][1080,2400]"><node text="Name" package="com.example" bounds="[0,0][1080,200]" /><node text="Email" package="com.example" bounds="[0,200][1080,400]" /></node>',
        '</hierarchy>',
      ].join(''),
      { windowCount: 1, nodeCount: 3 },
      ['INSTRUMENTATION_RESULT: missingRootWindowTypes=2'],
    ),
    helperArtifact,
  });

  const published = androidSnapshotPublicationInput(capture);
  assert.deepEqual(published.androidSnapshot?.missingRootWindowTypes, [2]);
  assert.deepEqual(published.keyboard, {
    kind: 'unmeasurable',
    reason: 'window-root-unavailable',
  });
});

test('a stop the snapshot hides is listed by its first presented descendant', async () => {
  const xml = readFileSync(
    new URL('../fixtures/talkback/compose-clock.xml', import.meta.url),
    'utf8',
  );
  const capture = await snapshotAndroid(device, {
    helperAdb: helperAdbServing({}, xml),
    helperArtifact,
  });
  const publication = androidSnapshotPublicationInput(capture);
  const evidence = (await readSnapshotScreenReaderOrderEvidence(publication))!;
  const labelByIndex = new Map(publication.nodes.map((node) => [node.index, node.label]));
  // The capture lists the tip popup's window first.
  const [popup, app] = evidence.windows.map(({ nodeIndexes, omittedStops }) => ({
    labels: nodeIndexes.map((index) => labelByIndex.get(index)),
    omittedStops,
  }));
  expect(popup!.labels).toContain('Dismiss');
  // TalkBack reads the clock face and the date row as label-less containers.
  expect(app!.labels.slice(0, 5)).toEqual([
    'World Clock',
    'More options',
    '5:35\u200aPM',
    'Sat, Nov 21',
    'No locations',
  ]);
  expect(app!.omittedStops).toBe(0);
});
