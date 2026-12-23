import fs from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import {
  FINAL_HAR_BUDGET_MS,
  finalizeCapture,
  networkArtifacts,
  snapshotCapture,
  startLimrunHarCapture,
  type LimrunHarCapture,
  type LimrunHarTunnelClient,
  type NetworkCapture,
} from './network-har.ts';
import { harEntry } from './network-dump.fixtures.ts';
import {
  recordedProducerOutputs,
  type RecordedProducerOutputs,
} from './producer-outputs.fixtures.ts';

afterEach(() => vi.restoreAllMocks());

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

/** Stores the first part of one HAR and then fails, as a full disk does. */
function failNextWriteMidway(): void {
  vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (file, data) => {
    fs.writeFileSync(file as string, String(data).slice(0, 20));
    throw new Error('ENOSPC: no space left on device');
  });
}

const FULL_DISK_RECORD = {
  phase: 'unavailable',
  reason: 'har-write-failed',
  message: 'ENOSPC: no space left on device',
};

test.each([
  ['snapshot', snapshotCapture],
  ['final delivery', finalizeCapture],
])('a write that fails midway leaves no file, and the next %s is written', async (_label, next) => {
  const outputs = recordedProducerOutputs();
  const capture = liveCapture(outputs);
  failNextWriteMidway();

  expect(await snapshotCapture(capture)).toEqual(FULL_DISK_RECORD);
  expect(fs.readdirSync(outputs.dir)).toEqual([]);
  expect(capture.output.live()).toBe(true);

  const record = await next(capture);
  expect(record?.phase).toBe('written');
  expect(JSON.parse(fs.readFileSync(outputs.committed[0]!.path, 'utf8')).log.version).toBe('1.2');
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

test.each([
  ['succeeds', () => {}],
  ['fails midway', failNextWriteMidway],
])(
  'a last HAR that misses its budget is unavailable, and leaves no file when its write %s later',
  async (_label, arm) => {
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

    arm();
    const write = vi.spyOn(fs.promises, 'writeFile');
    openGate();
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    await Promise.allSettled([write.mock.results[0]!.value]);
    await vi.waitFor(() => expect(fs.readdirSync(outputs.dir)).toEqual([]));
    expect(capture.output.live()).toBe(false);
    expect(outputs.committed).toEqual([]);
  },
);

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

type InspectionEvent = Parameters<
  NonNullable<Parameters<LimrunHarTunnelClient['startTunnel']>[0]['onInspectionEvent']>
>[0];
type Direction = 'request' | 'response';
type HarEntry = ReturnType<typeof harEntry>;

const REQUEST_ID = 'request-1';
const DIRECTIONS: readonly Direction[] = ['request', 'response'];
/** The head of a JWT. Only text that is known to be cut hides one that stops in its second part. */
const CUT_JWT = 'eyJhbGciOiJIUzI1NiJ9xx.eyJzdWIiOiIx';

/** What the HAR holds of one request whose body of `direction` the tunnel reported as `body`. */
async function capturedEntry(
  direction: Direction,
  body: Uint8Array,
  mimeType: string,
  limrun: Partial<HarEntry['_limrun']> = {},
): Promise<HarEntry> {
  let report: ((event: InspectionEvent) => void) | undefined;
  const started = await startLimrunHarCapture(
    {
      startTunnel: async ({ onInspectionEvent }) => {
        report = onInspectionEvent;
        return { tunnelId: 'tunnel-1', close: () => {} } as never;
      },
    },
    undefined,
  );
  if (!started.ok || !report) throw new Error('expected the capture to start');
  const entry = harEntry(1);
  const data = {
    ...entry,
    request: { ...entry.request, postData: { mimeType, text: '' } },
    response: { ...entry.response, content: { size: body.byteLength, mimeType } },
    _limrun: { ...entry._limrun, ...limrun },
  };
  report({ type: 'body', requestId: REQUEST_ID, direction, body } as InspectionEvent);
  report({ type: 'complete', requestId: REQUEST_ID, data } as InspectionEvent);
  const [captured] = started.capture.harEntries();
  if (!captured) throw new Error('expected one captured request');
  return captured;
}

const bodyText = ({ request, response }: HarEntry, direction: Direction) =>
  direction === 'request' ? request.postData?.text : response.content.text;

test.each(DIRECTIONS)('the HAR names a binary %s body by its size', async (direction) => {
  const entry = await capturedEntry(direction, new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg');

  expect(bodyText(entry, direction)).toBe('[base64 body, 4 chars]');
  expect(entry._limrun).not.toHaveProperty('requestBodyEncoding');
  expect(entry.response.content).not.toHaveProperty('encoding');
});

test.each(DIRECTIONS)(
  'the HAR hides a secret that the cut of a %s body left',
  async (direction) => {
    const body = new TextEncoder().encode(CUT_JWT);
    const flag = direction === 'request' ? 'requestBodyTruncated' : 'responseBodyTruncated';

    expect(bodyText(await capturedEntry(direction, body, 'text/plain'), direction)).toBe(CUT_JWT);
    const cut = await capturedEntry(direction, body, 'text/plain', { [flag]: true });
    expect(bodyText(cut, direction)).toContain('[REDACTED]');
    expect(bodyText(cut, direction)).not.toContain(CUT_JWT);
  },
);
