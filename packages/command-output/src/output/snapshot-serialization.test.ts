import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { PostGestureOutcome } from '@agent-device/contracts/snapshot-model';
import { serializeSnapshotResult } from './result-serialization.ts';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';

test('serializeSnapshotResult includes Android backend metadata', () => {
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    appBundleId: 'com.callstack.agentdevicelab',
    androidSnapshot: {
      backend: 'android-helper',
      helperVersion: '0.13.3',
      installReason: 'current',
      waitForIdleTimeoutMs: 500,
      nodeCount: 12,
    },
    identifiers: {
      session: 'qa',
    },
  });

  assert.deepEqual(data, {
    nodes: [],
    truncated: false,
    appBundleId: 'com.callstack.agentdevicelab',
    androidSnapshot: {
      backend: 'android-helper',
      helperVersion: '0.13.3',
      installReason: 'current',
      waitForIdleTimeoutMs: 500,
      nodeCount: 12,
    },
  });
});

test('serializeSnapshotResult preserves the response-level refsGeneration (ADR 0014)', () => {
  const data = serializeSnapshotResult({
    nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'Button', label: 'Go' }],
    truncated: false,
    refsGeneration: 752890,
    identifiers: { session: 'qa' },
  } as Parameters<typeof serializeSnapshotResult>[0]);

  assert.equal(data.refsGeneration, 752890);
  // The node tree stays plain — the generation rides once at the response level.
  assert.equal((data.nodes as Array<{ ref?: string }>)[0]?.ref, 'e1');
});

test('serializeSnapshotResult maps capture quality annotation to public snapshotQuality', () => {
  const snapshotQuality = {
    state: 'healthy',
    backend: 'tree',
  } as const;
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    quality: snapshotQuality,
    identifiers: {
      session: 'qa',
    },
  } as Parameters<typeof serializeSnapshotResult>[0] & { quality: typeof snapshotQuality });

  assert.deepEqual(data, {
    nodes: [],
    truncated: false,
    snapshotQuality,
  });
});

test('serializeSnapshotResult includes snapshot diagnostics', () => {
  const snapshotDiagnostics = {
    stats: {
      count: 3,
      p50Ms: 450,
      p95Ms: 1_800,
      maxMs: 1_800,
      slowThresholdMs: 1_500,
      platform: 'android',
    },
    warning: 'Warning: android snapshots are slow in this run: p95 1800ms over 3 captures.',
  } as const;
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    snapshotDiagnostics,
    identifiers: {
      session: 'qa',
    },
  });

  assert.deepEqual(data, {
    nodes: [],
    truncated: false,
    snapshotDiagnostics,
  });
});

// #3182: the viewport rides the response once, beside the tree. An absent one stays absent rather
// than serializing as an empty box.
test('serializeSnapshotResult publishes the viewport beside the tree (#3182)', () => {
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    viewport: snapshotViewportSizeFrom({ x: 0, y: 0, width: 390, height: 844 }),
    identifiers: { session: 'qa' },
  });

  assert.deepEqual(data.viewport, { width: 390, height: 844 });
});

test('serializeSnapshotResult omits an absent viewport instead of minting one (#3182)', () => {
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    identifiers: { session: 'qa' },
  });

  assert.equal('viewport' in data, false);
});

// #3565: settle's presented-surface confirmation reads the fact off the baseline, and a caller that
// stores a response as its baseline reads it off this payload. An unclassified capture publishes no
// key rather than the `unknown` a reader would default to — absence already means that here, and a
// producer that never looked must not look like one that answered.
test('serializeSnapshotResult publishes the presented-surface fact beside the tree (#3565)', () => {
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    presentedSurface: 'presented',
    identifiers: { session: 'qa' },
  });

  assert.equal(data.presentedSurface, 'presented');
});

test('serializeSnapshotResult omits a presented surface the producer did not read (#3565)', () => {
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    identifiers: { session: 'qa' },
  });

  assert.equal('presentedSurface' in data, false);
});

test('serializeSnapshotResult publishes the post-gesture outcome beside the tree', () => {
  const postGestureOutcome: PostGestureOutcome = {
    kind: 'loading',
    gesture: { action: 'open', positionals: [] },
  };
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    postGestureOutcome,
    identifiers: { session: 'qa' },
  });

  assert.deepEqual(data.postGestureOutcome, postGestureOutcome);
});

test('serializeSnapshotResult omits the post-gesture outcome of a tree read at rest', () => {
  const data = serializeSnapshotResult({
    nodes: [],
    truncated: false,
    identifiers: { session: 'qa' },
  });

  assert.equal('postGestureOutcome' in data, false);
});

test('serializeSnapshotResult retains clipping notes with or without a capture verdict', () => {
  const snapshotQualityNotes = [
    { code: 'regular-geometry-clipped' as const, clippedNodeCount: 1, droppedNodeCount: 1 },
  ];
  for (const snapshotQuality of [
    undefined,
    { state: 'healthy' as const, backend: 'tree' as const },
  ]) {
    const data = serializeSnapshotResult({
      nodes: [],
      identifiers: { session: 'qa' },
      snapshotQualityNotes,
      ...(snapshotQuality ? { snapshotQuality } : {}),
    });
    assert.deepEqual(data.snapshotQualityNotes, snapshotQualityNotes);
    assert.equal(data.snapshotQuality, snapshotQuality);
  }
  assert.equal(
    'snapshotQualityNotes' in
      serializeSnapshotResult({ nodes: [], identifiers: { session: 'qa' } }),
    false,
  );
});

test('a snapshot-first attach keeps its bundle in JSON and names it in the text', async () => {
  const { formatSnapshotText } = await import('./snapshot.ts');
  const data = serializeSnapshotResult({
    nodes: [{ ref: 'e1', index: 0, depth: 0, type: 'Button', label: 'Go' }],
    appName: 'com.example.app',
    appBundleId: 'com.example.app',
    attachedAppBundleId: 'com.example.app',
    identifiers: { session: 'qa' },
  });

  assert.equal(data.attachedAppBundleId, 'com.example.app');
  const lines = formatSnapshotText(data).split('\n');
  assert.ok(lines.includes('App: com.example.app'));
  assert.ok(
    lines.includes(
      'Attached: com.example.app was already on screen; this session now targets it. A bare close leaves it running.',
    ),
  );
  // A snapshot of an opened app carries no attachment line.
  const opened = formatSnapshotText(
    serializeSnapshotResult({
      nodes: [],
      appBundleId: 'com.example.app',
      identifiers: { session: 'qa' },
    }),
  );
  assert.ok(!opened.includes('Attached:'));
});
