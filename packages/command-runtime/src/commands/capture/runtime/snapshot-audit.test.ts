import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createAgentDevice } from '../../../runtime.ts';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { attachSnapshotScreenReaderOrderEvidence } from '@agent-device/contracts/capture';
import type { BackendSnapshotOptions } from '@agent-device/contracts/backend';

test('runtime web audit captures rects without adding them to ordinary snapshots', async () => {
  const captureOptions: Array<BackendSnapshotOptions | undefined> = [];
  const capture = {
    snapshot: makeSnapshotState(
      [
        {
          index: 0,
          ref: 'e1',
          depth: 0,
          type: 'button',
          rect: { x: 0, y: 0, width: 80, height: 40 },
        },
        {
          index: 1,
          ref: 'e2',
          depth: 0,
          type: 'button',
          label: 'Save',
          rect: { x: 0, y: 50, width: 80, height: 40 },
        },
        {
          index: 2,
          ref: 'e3',
          depth: 0,
          type: 'button',
          label: 'Save',
          rect: { x: 0, y: 100, width: 80, height: 40 },
        },
        {
          index: 3,
          ref: 'e4',
          depth: 0,
          type: 'link',
          rect: { x: 0, y: 150, width: 80, height: 40 },
        },
      ],
      { backend: 'web', producer: 'agent-browser' },
    ),
  };
  const device = createAgentDevice({
    backend: {
      platform: 'web',
      captureSnapshot: async (_context, options) => {
        captureOptions.push(options);
        return capture;
      },
    },
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: { get: () => undefined, set: () => {} },
    policy: localCommandPolicy(),
  });

  const result = await device.capture.auditSnapshot({});

  assert.equal(captureOptions[0]?.includeRects, true);
  assert.deepEqual(
    result.findings.map(({ kind, ref }) => [kind, ref]),
    [
      ['missing-name', '@e1'],
      ['ambiguous-name', '@e2'],
      ['ambiguous-name', '@e3'],
      ['missing-name', '@e4'],
    ],
  );

  await device.capture.snapshot({});

  assert.equal(captureOptions[1]?.includeRects, undefined);
});

test('runtime audit appends native issues without altering heuristic findings or assigning native refs', async () => {
  const nativeAuditFindings = [
    {
      source: 'native',
      kind: 'native',
      severity: 'warning',
      platform: 'ios',
      auditType: 'contrast',
      description: 'Low contrast',
      rect: { x: 1, y: 2, width: 3, height: 4 },
    },
  ] as const;
  const calls: string[] = [];
  const capture = {
    snapshot: makeSnapshotState(
      [
        {
          index: 0,
          depth: 0,
          type: 'Button',
          hittable: true,
          rect: { x: 10, y: 20, width: 22, height: 22 },
        },
      ],
      { backend: 'xctest' },
    ),
  };
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: async () => {
        calls.push('snapshot');
        return capture;
      },
      accessibilityAudit: async () => {
        calls.push('audit');
        return [...nativeAuditFindings];
      },
    },
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: { get: () => undefined, set: () => {} },
    policy: localCommandPolicy(),
  });
  const result = await device.capture.auditSnapshot({});
  assert.deepEqual(calls, ['snapshot', 'audit']);
  assert.equal(result.findings.filter((finding) => finding.kind === 'small-target').length, 1);
  assert.deepEqual(
    result.findings.filter((finding) => finding.kind === 'native'),
    nativeAuditFindings,
  );
});

test('runtime audit reports the backend capture screen-reader order as refs', async () => {
  const snapshot = attachSnapshotScreenReaderOrderEvidence(
    makeSnapshotState(
      [
        { index: 0, depth: 0, type: 'android.widget.TextView', label: 'Title' },
        { index: 1, depth: 0, type: 'android.widget.Button', label: 'Save' },
      ],
      { backend: 'android', producer: 'android-uiautomator' },
    ),
    () => ({ windows: [{ nodeIndexes: [1, 0], omittedStops: 0 }] }),
  );
  const device = createAgentDevice({
    backend: { platform: 'android', captureSnapshot: async () => ({ snapshot }) },
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: { get: () => undefined, set: () => {} },
    policy: localCommandPolicy(),
  });
  const result = await device.capture.auditSnapshot({});
  assert.deepEqual(result.screenReaderOrder, {
    estimatedFrom: 'talkback-16.2',
    windows: [{ refs: ['@e2', '@e1'] }],
  });
});
