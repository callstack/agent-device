import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import {
  readSnapshotClickabilityEvidence,
  readSnapshotOcclusionContextEvidence,
  type SnapshotClickabilityEvidence,
} from '@agent-device/contracts/capture';
import { snapshotAndroid } from '../snapshot.ts';
import { buildUiHierarchySnapshot } from '../ui-hierarchy.ts';
import { buildAndroidSnapshotClickabilityEvidence } from '../snapshot-clickability.ts';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { AndroidAdbExecutor } from '../snapshot-helper.ts';
import {
  ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
  trustedInstalledSnapshotHelperResult,
} from './test-utils/android-snapshot-helper.ts';
import { resetAndroidSnapshotHelperInstallCache } from '../snapshot-helper-install.ts';
import { resetAndroidSnapshotHelperSessions } from '../snapshot-helper-session-lifecycle.ts';
import { androidSnapshotPublicationInput } from '../snapshot-capture.ts';
import { parseUiHierarchyXml } from './ui-hierarchy-fixtures.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn() };
});
vi.mock('../adb.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adb.ts')>();
  return { ...actual, sleep: vi.fn() };
});

import './test-utils/android-host-test-setup.ts';

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
  booted: true,
};

afterEach(() => {
  resetAndroidSnapshotHelperInstallCache();
  resetAndroidSnapshotHelperSessions();
});

test('retains Android helper clickable facts from the same hierarchy projection', () => {
  const built = buildUiHierarchySnapshot(
    parseUiHierarchyXml(`<hierarchy>
      <node resource-id="true-node" bounds="[0,0][20,20]" clickable="true" long-clickable="true" />
      <node resource-id="false-node" bounds="[0,20][20,40]" clickable="false" long-clickable="false" focusable="true" />
      <node resource-id="absent-node" bounds="[0,40][20,60]" scrollable="true" />
    </hierarchy>`),
    undefined,
    { raw: true },
  );
  const evidence = buildAndroidSnapshotClickabilityEvidence(built);
  const publicSnapshot = { nodes: built.nodes };
  assert.equal(evidence.kind, 'exact');
  if (evidence.kind !== 'exact') throw new Error('Android evidence must be exact');

  assert.deepEqual(
    [...evidence.clickableByNodeIndex.entries()],
    [
      [0, true],
      [1, false],
      [2, false],
    ],
  );
  assert.deepEqual(
    [...evidence.longClickableByNodeIndex.entries()],
    [
      [0, true],
      [1, false],
      [2, undefined],
    ],
  );
  assert.equal(publicSnapshot.nodes[1]?.hittable, true);
  assert.deepEqual(
    publicSnapshot.nodes.map((node) => [node.clickable, node.focusable, node.scrollable]),
    [
      [true, false, false],
      [false, true, false],
      [false, false, true],
    ],
  );
  assert.deepEqual(
    publicSnapshot.nodes.map((node) => node.longClickable),
    [true, false, undefined],
  );
  assert.equal(JSON.stringify(publicSnapshot.nodes[2]).includes('longClickable'), false);
  assert.equal(readSnapshotClickabilityEvidence(publicSnapshot), undefined);
});

test('only raw Android nodes report observed accessibility importance', () => {
  const tree = parseUiHierarchyXml(`<hierarchy>
    <node ax-id="0" text="Shown" bounds="[0,0][80,40]" clickable="true" important="true" />
    <node ax-id="1" text="Hidden" bounds="[0,40][80,80]" clickable="true" important="false" />
    <node ax-id="2" text="Unknown" bounds="[0,80][80,120]" clickable="true" />
  </hierarchy>`);
  const raw = buildUiHierarchySnapshot(tree, undefined, { raw: true });
  assert.deepEqual(
    raw.nodes.map((node) => node.importantForAccessibility),
    [true, false, undefined],
  );
  assert.equal('importantForAccessibility' in raw.nodes[2]!, false);

  const regular = buildUiHierarchySnapshot(tree, undefined, {});
  assert.equal(regular.nodes.length, 3);
  assert.equal(
    regular.nodes.some((node) => 'importantForAccessibility' in node),
    false,
  );
});

test('the regular projection keeps the clickability facts off the node', () => {
  const built = buildUiHierarchySnapshot(
    parseUiHierarchyXml(`<hierarchy>
      <node class="android.widget.ScrollView" resource-id="list" bounds="[0,0][100,100]" scrollable="true">
        <node class="android.widget.Button" resource-id="visible-row" text="Visible" bounds="[0,0][100,40]" clickable="true" long-clickable="false" focusable="true" />
        <node class="android.widget.Button" resource-id="clipped-row" text="Clipped" bounds="[0,200][100,240]" clickable="true" long-clickable="true" />
      </node>
    </hierarchy>`),
    undefined,
    {},
  );
  const evidence = buildAndroidSnapshotClickabilityEvidence(built);
  if (evidence.kind !== 'exact') throw new Error('Android evidence must be exact');

  assert.deepEqual(
    built.nodes.map((node) => [node.identifier, node.hittable]),
    [
      ['list', undefined],
      ['visible-row', true],
    ],
  );
  assert.deepEqual(
    built.nodes.map((node) =>
      ['clickable', 'focusable', 'longClickable', 'scrollable'].filter((key) => key in node),
    ),
    [[], []],
  );
  assert.deepEqual(
    [...evidence.clickableByNodeIndex.entries()],
    [
      [0, false],
      [1, true],
    ],
  );
});

test('snapshotAndroid captures the hierarchy once and publishes the clickability it retains', async () => {
  let hierarchyCaptures = 0;
  const helperAdb: AndroidAdbExecutor = async (args) => {
    const installedHelper = trustedInstalledSnapshotHelperResult(args);
    if (installedHelper) return installedHelper;
    if (args[0] === 'shell' && args[1] === 'am' && args[2] === 'force-stop') {
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'install') {
      return { exitCode: 0, stdout: 'Success', stderr: '' };
    }
    if (args.includes('instrument')) {
      hierarchyCaptures += 1;
      return { exitCode: 0, stdout: helperOutput(), stderr: '' };
    }
    throw new Error(`unexpected helper adb args: ${args.join(' ')}`);
  };

  const result = await snapshotAndroid(device, {
    helperAdb,
    helperArtifact: ANDROID_SNAPSHOT_HELPER_FIXTURE_ARTIFACT,
    raw: true,
  });
  const publication = androidSnapshotPublicationInput(result);
  const evidence = readSnapshotClickabilityEvidence(publication);
  const occlusionContext = readSnapshotOcclusionContextEvidence(publication);

  assert.equal(hierarchyCaptures, 1);
  assert.equal(evidence?.kind, 'exact');
  assert.deepEqual(
    [
      ...(
        evidence as Extract<SnapshotClickabilityEvidence, { kind: 'exact' }>
      ).clickableByNodeIndex.values(),
    ],
    [false, true, false],
  );
  assert.ok(occlusionContext);
  assert.equal(occlusionContext?.nodes.length, result.nodes.length);
  assert.deepEqual(
    [...occlusionContext.sourceIndexByNodeIndex],
    [
      [0, 0],
      [1, 1],
      [2, 2],
    ],
  );
  assert.deepEqual(
    result.nodes.map((node) => node.clickable),
    [false, true, false],
  );
  assert.equal(JSON.stringify(result).includes('sourceIndexByNodeIndex'), false);
});

function helperOutput(): string {
  const xml = `<hierarchy>
    <node class="android.widget.FrameLayout" bounds="[0,0][390,844]" clickable="false">
      <node class="android.widget.Button" text="Save" bounds="[20,120][200,180]" clickable="true" />
      <node class="android.widget.TextView" text="Read only" bounds="[20,200][200,260]" clickable="false" />
    </node>
  </hierarchy>`;
  return [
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
    'INSTRUMENTATION_RESULT: windowCount=1',
    'INSTRUMENTATION_RESULT: nodeCount=3',
    'INSTRUMENTATION_RESULT: truncated=false',
    'INSTRUMENTATION_RESULT: elapsedMs=12',
    'INSTRUMENTATION_CODE: 0',
  ].join('\n');
}

test('open AndroidX drawer carries background source indexes across interactive projection', () => {
  const xml = `<hierarchy>
    <node class="android.widget.Button" text="Outside" clickable="true" bounds="[0,0][80,48]" />
    <node class="androidx.drawerlayout.widget.DrawerLayout" bounds="[0,48][720,1600]">
      <node class="android.widget.ScrollView" bounds="[0,48][720,1600]" drawing-order="1" ax-id="1" important="false">
        <node class="android.widget.Button" text="Search" clickable="true" bounds="[520,48][640,128]" />
      </node>
      <node class="android.widget.LinearLayout" visible-to-user="true" bounds="[0,48][560,1600]" drawing-order="2" ax-id="2" important="true">
        <node class="android.widget.ListView" focused="true" bounds="[0,144][560,1504]">
          <node class="android.widget.TextView" text="Recent" clickable="true" bounds="[128,197][544,235]" />
        </node>
      </node>
    </node>
  </hierarchy>`;
  function covered(input: string, raw = false) {
    const { occlusionContext: c } = buildUiHierarchySnapshot(
      parseUiHierarchyXml(input),
      undefined,
      { interactiveOnly: true, raw },
    );
    return c.nodes
      .filter((n) => c.androidDrawerBackground?.has(n.index))
      .map((n) => n.label)
      .filter(Boolean);
  }
  const { nodes, occlusionContext } = buildUiHierarchySnapshot(
    parseUiHierarchyXml(xml),
    undefined,
    {
      interactiveOnly: true,
      scope: 'Search',
    },
  );
  assert.deepEqual(
    nodes.map((n) => n.label),
    ['Search'],
  );
  const projected = nodes[0]!.index;
  const source = occlusionContext.sourceIndexByNodeIndex.get(projected);
  assert.ok(source !== undefined && source !== projected);
  assert.equal(occlusionContext.nodes[source]?.label, 'Search');
  assert.ok(occlusionContext.androidDrawerBackground?.has(source));
  assert.equal(occlusionContext.androidDrawerBackground?.has(projected), false);
  assert.deepEqual(covered(xml), ['Search']);
  assert.deepEqual(covered(xml.replace('[0,48][560,1600]', '[160,48][720,1600]')), ['Search']);
  assert.deepEqual(covered(xml, true), []);
  assert.deepEqual(covered(xml.replace('focused="true"', '')), ['Search']);
  assert.deepEqual(
    covered(
      xml
        .replace('important="true"', 'important="false"')
        .replace('important="false"', 'important="true"'),
    ),
    [],
  );
  assert.deepEqual(covered(xml.replace('important="true"', '')), []);
  assert.deepEqual(covered(xml.replace('important="false"', '')), []);
  assert.deepEqual(covered(xml.replace('drawing-order="2"', '')), []);
  assert.deepEqual(covered(xml.replace('drawing-order="2"', 'drawing-order="1"')), []);
  assert.deepEqual(
    covered(xml.replace('androidx.drawerlayout.widget.DrawerLayout', 'android.widget.FrameLayout')),
    [],
  );
});
