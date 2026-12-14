import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import {
  FINAL_HAR_BUDGET_MS,
  finalizeCapture,
  networkArtifacts,
  snapshotCapture,
  type LimrunHarCapture,
  type NetworkCapture,
} from './network-har.ts';
import {
  recordedProducerOutputs,
  type RecordedProducerOutputs,
} from './producer-outputs.fixtures.ts';

type LiveCapture = Extract<NetworkCapture, { phase: 'capturing' }>;

function liveCapture(
  outputs: RecordedProducerOutputs,
  overrides: Partial<LimrunHarCapture> = {},
): LiveCapture {
  return {
    phase: 'capturing',
    output: outputs.reserve('network-har', 'network.har'),
    capture: {
      entries: () => [],
      harEntries: () => [],
      failures: async () => ({ count: 0, truncated: 0 }),
      close: () => {},
      ...overrides,
    },
  };
}

test('two reads at once each publish a whole HAR of their own', async () => {
  const outputs = recordedProducerOutputs();
  const capture = liveCapture(outputs);

  const records = await Promise.all([snapshotCapture(capture), snapshotCapture(capture)]);

  expect(records.map((record) => record?.phase === 'written' && record.output.artifactId)).toEqual([
    'output-1',
    'output-2',
  ]);
  for (const { path } of outputs.committed) {
    expect(JSON.parse(fs.readFileSync(path, 'utf8')).log.version).toBe('1.2');
  }
});

test('a snapshot that cannot commit is unavailable, and the capture still delivers', async () => {
  const outputs = recordedProducerOutputs();
  const capture = liveCapture(outputs);
  vi.spyOn(capture.output, 'commit').mockRejectedValue(new Error('the daemon refused the output'));

  expect(await snapshotCapture(capture)).toEqual({
    phase: 'unavailable',
    reason: 'har-write-failed',
    message: 'the daemon refused the output',
  });
  expect((await finalizeCapture(capture)).phase).toBe('written');
  expect(outputs.delivered).toEqual(['output-1']);
});

test('a read whose lease started to end answers nothing until the teardown takes the capture', async () => {
  const outputs = recordedProducerOutputs();
  const capture = liveCapture(outputs);
  outputs.endLease();

  expect(await snapshotCapture(capture)).toBeUndefined();
  expect(outputs.committed).toEqual([]);
});

test('the teardown drops reads that still wait, and they answer with the delivered HAR', async () => {
  const outputs = recordedProducerOutputs();
  const capture = liveCapture(outputs);

  const reads = [snapshotCapture(capture), snapshotCapture(capture), snapshotCapture(capture)];
  const final = await finalizeCapture(capture);

  expect(await Promise.all(reads)).toEqual([final, final, final]);
  // The first read had its turn already or none did; the ones behind it never write.
  expect(outputs.committed.length).toBeLessThanOrEqual(2);
  expect(outputs.delivered).toHaveLength(1);
});

test('a last HAR that misses its budget is unavailable and publishes nothing later', async () => {
  const outputs = recordedProducerOutputs();
  const { promise: gate, resolve: openGate } = Promise.withResolvers<void>();
  const capture = liveCapture(outputs, {
    failures: async () => {
      await gate;
      return { count: 0, truncated: 0 };
    },
  });
  vi.useFakeTimers();
  try {
    const finalized = finalizeCapture(capture);
    await vi.advanceTimersByTimeAsync(FINAL_HAR_BUDGET_MS);
    expect(await finalized).toEqual({
      phase: 'unavailable',
      reason: 'har-write-failed',
      message: 'the HAR was not written within 8 seconds',
    });
  } finally {
    vi.useRealTimers();
  }

  openGate();
  await vi.waitFor(() => expect(fs.readdirSync(outputs.dir)).toEqual([]));
  expect(capture.output.live()).toBe(false);
  expect(outputs.committed).toEqual([]);
});

test('a written record reports the HAR unavailable once its download id has ended', async () => {
  const outputs = recordedProducerOutputs();
  const record = await finalizeCapture(liveCapture(outputs));
  expect(networkArtifacts(record).status).toBe('ready');

  outputs.expire(outputs.committed[0]!.artifactId);

  const listed = networkArtifacts(record);
  expect(listed.status).toBe('unavailable');
  expect(listed.cloudArtifacts).toEqual([
    expect.objectContaining({ availability: 'unavailable', metadata: { reason: 'har-expired' } }),
  ]);
  expect(listed.cloudArtifacts[0]).not.toHaveProperty('artifactId');
});
