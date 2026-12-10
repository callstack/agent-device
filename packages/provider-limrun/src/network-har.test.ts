import { expect, test } from 'vitest';
import { networkArtifacts, writeCaptureRecord, type NetworkCapture } from './network-har.ts';
import { recordedProducerOutputs } from './producer-outputs.fixtures.ts';

test('two writes of one capture at once each commit their own snapshot', async () => {
  const outputs = recordedProducerOutputs();
  const capture: NetworkCapture = {
    phase: 'capturing',
    output: outputs.reserve('network-har', 'network-lease.har'),
    capture: {
      entries: () => [],
      failures: async () => ({ count: 0, truncated: 0 }),
      close: () => {},
    },
  };

  // An artifacts read and a release can write the same reserved destination at once.
  const records = await Promise.all([writeCaptureRecord(capture), writeCaptureRecord(capture)]);

  expect(records.map((record) => record.phase)).toEqual(['written', 'written']);
  expect(records.map((record) => record.phase === 'written' && record.output.artifactId)).toEqual(
    outputs.committed.map(({ artifactId }) => artifactId),
  );
});

test('a write that cannot commit is an unavailable record and leaves no partial file', async () => {
  const outputs = recordedProducerOutputs();
  const output = outputs.reserve('network-har', 'network-lease.har');
  const capture: NetworkCapture = {
    phase: 'capturing',
    output: {
      ...output,
      commit: async () => {
        throw new Error('the daemon refused the output');
      },
    },
    capture: {
      entries: () => [],
      failures: async () => ({ count: 0, truncated: 0 }),
      close: () => {},
    },
  };

  expect(await writeCaptureRecord(capture)).toEqual({
    phase: 'unavailable',
    reason: 'har-write-failed',
    message: 'the daemon refused the output',
  });
  expect(outputs.committed).toEqual([]);
  const { existsSync } = await import('node:fs');
  expect(existsSync(output.sink.destination)).toBe(false);
});

test('a written record reports the HAR unavailable once its download id has ended', async () => {
  const outputs = recordedProducerOutputs();
  const record = await writeCaptureRecord({
    phase: 'capturing',
    output: outputs.reserve('network-har', 'network-lease.har'),
    capture: {
      entries: () => [],
      failures: async () => ({ count: 0, truncated: 0 }),
      close: () => {},
    },
  });
  expect(networkArtifacts(record).status).toBe('ready');

  outputs.expire(outputs.committed[0]!.artifactId);

  const listed = networkArtifacts(record);
  expect(listed.status).toBe('unavailable');
  expect(listed.cloudArtifacts).toEqual([
    expect.objectContaining({ availability: 'unavailable', metadata: { reason: 'har-expired' } }),
  ]);
  expect(listed.cloudArtifacts[0]).not.toHaveProperty('artifactId');
});
