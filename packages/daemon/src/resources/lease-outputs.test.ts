import fs from 'node:fs';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  createRuntimeStateHandle,
  type RuntimeStateHandle,
} from '@agent-device/host-kit/runtime-slots';
import type { DeviceLease, OutputReservation } from '@agent-device/contracts/device';
import {
  cleanupDownloadableArtifact,
  endLeaseOutputs,
  listDownloadableArtifacts,
  listExpiredArtifacts,
  openDownloadableArtifact,
  type DownloadableArtifactReader,
} from './artifact-tracking.ts';
import {
  DELIVERY_LIFETIME_MS,
  leaseOutputsDir,
  leaseProducerOutputs,
  retainedNetworkArtifacts,
  RETAINED_SNAPSHOTS,
  SNAPSHOT_LIFETIME_MS,
} from './lease-outputs.ts';

const LEASE: DeviceLease = {
  leaseId: 'lease-1',
  tenantId: 'tenant-a',
  runId: 'run-1',
  backend: 'android-instance',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
};
const OWNER = { tenantId: LEASE.tenantId, leaseId: LEASE.leaseId };
const FOREIGN_READERS = [
  { case: 'another tenant that knows the lease id', tenantId: 'tenant-b', leaseId: LEASE.leaseId },
  { case: 'another lease of the tenant', tenantId: LEASE.tenantId, leaseId: 'lease-2' },
  { case: 'the tenant without a lease', tenantId: LEASE.tenantId, leaseId: undefined },
];
const HAR_FILE_NAME = 'network.har';
const LEASE_ENDED = { code: 'COMMAND_FAILED', details: { reason: 'LEASE_NOT_FOUND' } };

let runtime: RuntimeStateHandle;
let stateDir: string;

beforeEach(() => {
  runtime = createRuntimeStateHandle();
  stateDir = mkdtempForTestSync('lease-outputs-');
});
afterEach(() => {
  vi.useRealTimers();
  runtime.dispose();
});

/** Runs a test body inside the daemon's runtime state, as every request does. */
function inDaemon(name: string, body: () => Promise<void>): void {
  test(name, async () => await runtime.run(body));
}

function reserve(lease: DeviceLease = LEASE): OutputReservation {
  return leaseProducerOutputs(stateDir, lease).reserve('network-har', HAR_FILE_NAME);
}

async function commit(reservation: OutputReservation, text = 'snapshot') {
  fs.writeFileSync(reservation.sink.destination, text);
  return await reservation.commit();
}

async function deliver(reservation: OutputReservation, text = 'final') {
  fs.writeFileSync(reservation.sink.destination, text);
  return await reservation.deliver();
}

async function listedIds(reader: DownloadableArtifactReader = OWNER): Promise<string[]> {
  return (await listDownloadableArtifacts(reader, process.env)).map(({ id }) => id);
}

async function download(id: string, reader: DownloadableArtifactReader = OWNER): Promise<string> {
  const opened = await openDownloadableArtifact(id, reader, process.env);
  try {
    return (await buffer(opened.stream)).toString('utf8');
  } finally {
    opened.release();
  }
}

const filesOnDisk = () => fs.readdirSync(leaseOutputsDir(stateDir));

inDaemon(
  'a reservation is private until it commits, and then only its lease reads it',
  async () => {
    const reservation = reserve();
    fs.writeFileSync(reservation.sink.destination, '{"log":{}}');
    expect(path.dirname(reservation.sink.destination)).toBe(leaseOutputsDir(stateDir));
    expect(fs.statSync(leaseOutputsDir(stateDir)).mode & 0o777).toBe(0o700);
    expect(await listedIds()).toEqual([]);

    const { artifactId } = await reservation.commit();

    expect(await listDownloadableArtifacts(OWNER, process.env)).toEqual([
      expect.objectContaining({
        id: artifactId,
        artifactType: 'network-har',
        filename: HAR_FILE_NAME,
      }),
    ]);
    for (const { case: _case, ...reader } of FOREIGN_READERS) {
      expect(await listedIds(reader)).toEqual([]);
      await expect(download(artifactId, reader)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
    expect(await download(artifactId)).toBe('{"log":{}}');
  },
);

inDaemon('a directory that others can read is closed before a producer writes to it', async () => {
  fs.mkdirSync(leaseOutputsDir(stateDir), { mode: 0o755 });
  reserve();
  expect(fs.statSync(leaseOutputsDir(stateDir)).mode & 0o777).toBe(0o700);
});

test('a daemon that stops removes the file its producer still writes and publishes nothing after', async () => {
  const reservation = await runtime.run(async () => reserve());
  fs.writeFileSync(reservation.sink.destination, 'half a capture');

  runtime.dispose();

  expect(filesOnDisk()).toEqual([]);
  expect(reservation.live()).toBe(false);
  await expect(reservation.commit()).rejects.toMatchObject(LEASE_ENDED);
});

inDaemon(
  'the disk never holds more than the retained snapshots, also under open downloads',
  async () => {
    const reservation = reserve();
    const first = await commit(reservation, 'snapshot 0');
    const opened = await openDownloadableArtifact(first.artifactId, OWNER, process.env);
    const cut = new Promise<void>((resolve) => opened.stream.once('close', () => resolve()));
    opened.stream.on('error', () => {});
    const kept: string[] = [];
    for (let index = 1; index <= RETAINED_SNAPSHOTS; index += 1) {
      kept.push((await commit(reservation, `snapshot ${index}`)).artifactId);
      expect(filesOnDisk().length).toBeLessThanOrEqual(RETAINED_SNAPSHOTS);
    }

    await cut;
    expect(fs.existsSync(first.path)).toBe(false);
    expect(first.available()).toBe(false);
    expect((await listedIds()).sort()).toEqual(kept.sort());
    expect(await download(kept.at(-1)!)).toMatch(/^snapshot \d$/);
  },
);

inDaemon('commits at once still respect the snapshot bound', async () => {
  const writers = Array.from({ length: RETAINED_SNAPSHOTS + 2 }, () => reserve());
  await Promise.all(writers.map(async (writer) => await commit(writer)));
  expect(await listedIds()).toHaveLength(RETAINED_SNAPSHOTS);
  expect(filesOnDisk()).toHaveLength(RETAINED_SNAPSHOTS);
});

inDaemon('a commit waits for the one before it to free its place on the disk', async () => {
  const writer = reserve();
  const oldest = await commit(writer, 'oldest');
  for (let index = 1; index < RETAINED_SNAPSHOTS; index += 1) await commit(writer);
  const opened = await openDownloadableArtifact(oldest.artifactId, OWNER, process.env);
  opened.stream.on('error', () => {});

  const committedOnDisk = await Promise.all(
    [reserve(), reserve()].map(async (reservation) => {
      await commit(reservation);
      return filesOnDisk().filter((file) => !file.endsWith('.partial')).length;
    }),
  );

  expect(committedOnDisk).toEqual([RETAINED_SNAPSHOTS, RETAINED_SNAPSHOTS]);
});

inDaemon('a snapshot leaves the disk at its age limit, also under an open download', async () => {
  vi.useFakeTimers();
  const { artifactId, path: file } = await commit(reserve());
  // Opened halfway, so the download's own deadline comes after the snapshot's.
  await vi.advanceTimersByTimeAsync(SNAPSHOT_LIFETIME_MS / 2);
  const opened = await openDownloadableArtifact(artifactId, OWNER, process.env);
  opened.stream.on('error', () => {});

  await vi.advanceTimersByTimeAsync(SNAPSHOT_LIFETIME_MS / 2);
  vi.useRealTimers();

  await vi.waitFor(() => expect(fs.existsSync(file)).toBe(false));
  expect(opened.stream.destroyed).toBe(true);
});

test.each([
  ['a client that stalls after the last byte was read', 1],
  ['a second download while the first one completes', 2],
])('a delivered output leaves the disk at its deadline under %s', async (_case, downloads) => {
  await runtime.run(async () => {
    vi.useFakeTimers();
    const reservation = reserve();
    endLeaseOutputs(LEASE.leaseId);
    const { artifactId, path: file } = await deliver(reservation);
    // Opened halfway, so the download's own deadline comes after the output's.
    await vi.advanceTimersByTimeAsync(DELIVERY_LIFETIME_MS / 2);
    const open = await Promise.all(
      Array.from({ length: downloads }, () =>
        openDownloadableArtifact(artifactId, OWNER, process.env),
      ),
    );
    const stalled = open.pop()!;
    stalled.stream.on('error', () => {});
    // The HTTP route asks for the cleanup once it has read the last byte of any download.
    cleanupDownloadableArtifact(artifactId);
    for (const { release } of open) release();

    await vi.advanceTimersByTimeAsync(DELIVERY_LIFETIME_MS / 2 - 1);
    expect(stalled.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();

    expect(stalled.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(false));
  });
});

inDaemon(
  'the end of the lease retires its snapshots and refuses the writes behind it',
  async () => {
    const reservation = reserve();
    const snapshot = await commit(reservation);
    const otherLease = { ...LEASE, leaseId: 'lease-2' };
    const other = await commit(reserve(otherLease));
    fs.writeFileSync(reservation.sink.destination, 'late');
    const queued = reservation.commit();

    endLeaseOutputs(LEASE.leaseId);

    await expect(queued).rejects.toMatchObject(LEASE_ENDED);
    expect(reservation.live()).toBe(false);
    expect(snapshot.available()).toBe(false);
    expect(() => leaseProducerOutputs(stateDir, LEASE).reserve('network-har', 'x.har')).toThrow(
      expect.objectContaining(LEASE_ENDED),
    );
    expect(other.available()).toBe(true);
    await vi.waitFor(() => expect(filesOnDisk()).toEqual([path.basename(other.path)]));
  },
);

inDaemon('a reservation delivers one final output after its lease ended', async () => {
  vi.useFakeTimers();
  const reservation = reserve();
  await commit(reservation);
  endLeaseOutputs(LEASE.leaseId);

  const final = await deliver(reservation);

  expect(await listedIds()).toEqual([final.artifactId]);
  await expect(reservation.deliver()).rejects.toMatchObject(LEASE_ENDED);
  await vi.advanceTimersByTimeAsync(DELIVERY_LIFETIME_MS - 1);
  expect(final.available()).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(final.available()).toBe(false);
});

inDaemon('a delivery that comes too long after the lease publishes nothing', async () => {
  vi.useFakeTimers();
  const reservation = reserve();
  fs.writeFileSync(reservation.sink.destination, 'late');
  endLeaseOutputs(LEASE.leaseId);
  await vi.advanceTimersByTimeAsync(DELIVERY_LIFETIME_MS);
  expect(filesOnDisk()).toEqual([]);

  fs.writeFileSync(reservation.sink.destination, 'later');
  await expect(reservation.deliver()).rejects.toMatchObject(LEASE_ENDED);

  expect(filesOnDisk()).toEqual([]);
  expect(await listedIds()).toEqual([]);
});

inDaemon(
  'a discarded reservation publishes nothing later and keeps the committed output',
  async () => {
    const reservation = reserve();
    const committed = await commit(reservation);
    fs.writeFileSync(reservation.sink.destination, 'abandoned');

    await reservation.discard();

    expect(filesOnDisk()).toEqual([path.basename(committed.path)]);
    await expect(commit(reservation)).rejects.toMatchObject(LEASE_ENDED);
    await expect(deliver(reservation)).rejects.toMatchObject(LEASE_ENDED);
    expect(filesOnDisk()).toEqual([]);
  },
);

test.each([
  ['nothing was written', () => {}],
  [
    'the destination is a symlink',
    (destination: string) => {
      const target = path.join(stateDir, 'host-file');
      fs.writeFileSync(target, 'host file');
      fs.symlinkSync(target, destination);
    },
  ],
] as const)('a publication is refused when %s', async (_case, arrange) => {
  await runtime.run(async () => {
    const reservation = reserve();
    for (const publish of [reservation.commit, reservation.deliver]) {
      arrange(reservation.sink.destination);
      await expect(publish()).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        message: 'The producer wrote no regular file to its output.',
      });
      expect(filesOnDisk()).toEqual([]);
    }
    expect(await listedIds()).toEqual([]);
  });
});

inDaemon('an ended output is reported as expired to its lease only', async () => {
  const reservation = reserve();
  const { artifactId } = await commit(reservation);
  expect(listExpiredArtifacts(OWNER)).toEqual([]);

  endLeaseOutputs(LEASE.leaseId);

  expect(listExpiredArtifacts(OWNER)).toEqual([
    expect.objectContaining({ id: artifactId, filename: HAR_FILE_NAME, reason: 'har-expired' }),
  ]);
  await expect(download(artifactId)).rejects.toMatchObject({
    details: { reason: 'har-expired' },
  });
  for (const { case: _case, ...reader } of FOREIGN_READERS) {
    expect(listExpiredArtifacts(reader)).toEqual([]);
    // The answer for an id this daemon never issued.
    await expect(download(artifactId, reader)).rejects.toMatchObject({
      details: { reason: 'RESOURCE_EXPIRED' },
    });
  }
});

inDaemon('the daemon answers for a lease whose provider keeps no record', async () => {
  const answer = async (reader: DownloadableArtifactReader = OWNER) =>
    await retainedNetworkArtifacts('limrun', reader, process.env);
  expect(await answer()).toBeUndefined();

  const { artifactId } = await commit(reserve());
  expect(await answer()).toMatchObject({
    status: 'ready',
    cloudArtifacts: [{ kind: 'network', artifactId, availability: 'ready' }],
  });

  endLeaseOutputs(LEASE.leaseId);
  expect(await answer()).toMatchObject({
    status: 'unavailable',
    cloudArtifacts: [{ kind: 'network', metadata: { reason: 'har-expired' } }],
  });
  for (const { case: _case, ...reader } of FOREIGN_READERS) {
    expect(await answer(reader)).toBeUndefined();
  }
});
