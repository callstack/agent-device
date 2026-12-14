import fs from 'node:fs';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { createRuntimeStateHandle } from '@agent-device/host-kit/runtime-slots';
import type { DeviceLease } from '@agent-device/contracts/device';
import {
  cleanupDownloadableArtifact,
  listDownloadableArtifacts,
  openDownloadableArtifact,
} from './artifact-tracking.ts';
import { RETAINED_COMMITS, createLeaseProducerOutputs } from './producer-outputs.ts';

const TENANT = 'tenant-a';
const OTHER_TENANT = 'tenant-b';
const LEASE_ID = 'lease-1';
const HAR_FILE_NAME = 'network-lease-1.har';

function lease(): DeviceLease {
  return {
    leaseId: LEASE_ID,
    tenantId: TENANT,
    runId: 'run-1',
    backend: 'android-instance',
    createdAt: 0,
    heartbeatAt: 0,
    expiresAt: 0,
  };
}

function setup() {
  const outputsDir = path.join(mkdtempForTestSync('producer-outputs-'), 'outputs');
  const runtime = createRuntimeStateHandle();
  const outputs = createLeaseProducerOutputs(outputsDir, lease());
  const listed = async (tenantId: string) =>
    await runtime.run(
      async () => await listDownloadableArtifacts({ tenantId, leaseId: LEASE_ID }, process.env),
    );
  const download = async (artifactId: string, tenantId: string) =>
    await runtime.run(async () => {
      const opened = await openDownloadableArtifact(
        artifactId,
        { tenantId, leaseId: LEASE_ID },
        process.env,
      );
      try {
        return (await buffer(opened.stream)).toString('utf8');
      } finally {
        opened.release();
      }
    });
  return { outputsDir, runtime, outputs, listed, download };
}

test('a reservation is downloadable only after it commits, and only by its tenant', async () => {
  const { outputsDir, runtime, outputs, listed, download } = setup();
  const reservation = runtime.run(() => outputs.reserve('network-har', HAR_FILE_NAME));
  try {
    expect(path.dirname(reservation.sink.destination)).toBe(outputsDir);
    fs.writeFileSync(reservation.sink.destination, '{"log":{}}');
    expect(await listed(TENANT)).toEqual([]);

    const committed = await runtime.run(() => reservation.commit());

    expect(await listed(TENANT)).toEqual([
      expect.objectContaining({
        id: committed.artifactId,
        artifactType: 'network-har',
        filename: HAR_FILE_NAME,
      }),
    ]);
    expect(await listed(OTHER_TENANT)).toEqual([]);
    expect(fs.existsSync(reservation.sink.destination)).toBe(false);
    expect(await download(committed.artifactId, TENANT)).toBe('{"log":{}}');
  } finally {
    runtime.dispose();
  }
});

test('a reservation keeps its newest commits of the kind downloadable and retires older ones', async () => {
  const { runtime, outputs, listed, download } = setup();
  const reservation = runtime.run(() => outputs.reserve('network-har', HAR_FILE_NAME));
  const retained = RETAINED_COMMITS['network-har'];
  try {
    const commits = [];
    for (let index = 0; index <= retained; index += 1) {
      fs.writeFileSync(reservation.sink.destination, `snapshot ${index}`);
      commits.push(await runtime.run(() => reservation.commit()));
    }
    const [retired, ...kept] = commits;

    expect((await listed(TENANT)).map(({ id }) => id).sort()).toEqual(
      kept.map(({ artifactId }) => artifactId).sort(),
    );
    expect(fs.existsSync(retired!.path)).toBe(false);
    expect(runtime.run(() => retired!.available())).toBe(false);
    expect(await download(kept[0]!.artifactId, TENANT)).toBe('snapshot 1');
  } finally {
    runtime.dispose();
  }
});

test('a committed output stops being available once the tracker cleans it up', async () => {
  const { runtime, outputs } = setup();
  const reservation = runtime.run(() => outputs.reserve('network-har', HAR_FILE_NAME));
  try {
    fs.writeFileSync(reservation.sink.destination, 'snapshot');
    const committed = await runtime.run(() => reservation.commit());
    expect(runtime.run(() => committed.available())).toBe(true);

    // A finished download and the retention timeout both end in this cleanup.
    runtime.run(() => cleanupDownloadableArtifact(committed.artifactId));

    expect(runtime.run(() => committed.available())).toBe(false);
    expect(fs.existsSync(committed.path)).toBe(false);
  } finally {
    runtime.dispose();
  }
});

test.each([
  ['nothing was written', () => {}],
  [
    'the destination is a symlink',
    (destination: string) => {
      const target = `${destination}.target`;
      fs.writeFileSync(target, 'host file');
      fs.symlinkSync(target, destination);
    },
  ],
] as const)('a commit is refused when %s', async (_case, arrange) => {
  const { runtime, outputs, listed } = setup();
  const reservation = runtime.run(() => outputs.reserve('network-har', HAR_FILE_NAME));
  try {
    arrange(reservation.sink.destination);
    await expect(runtime.run(() => reservation.commit())).rejects.toThrow();
    expect(await listed(TENANT)).toEqual([]);
  } finally {
    runtime.dispose();
  }
});

test('a discard removes the uncommitted write and keeps the committed output', async () => {
  const { runtime, outputs, listed } = setup();
  const reservation = runtime.run(() => outputs.reserve('network-har', HAR_FILE_NAME));
  try {
    fs.writeFileSync(reservation.sink.destination, 'committed');
    const committed = await runtime.run(() => reservation.commit());
    fs.writeFileSync(reservation.sink.destination, 'abandoned');

    await runtime.run(() => reservation.discard());

    expect(fs.existsSync(reservation.sink.destination)).toBe(false);
    expect((await listed(TENANT)).map(({ id }) => id)).toEqual([committed.artifactId]);
  } finally {
    runtime.dispose();
  }
});

test('each reservation gets its own private destination', () => {
  const { runtime, outputs } = setup();
  try {
    const first = runtime.run(() => outputs.reserve('network-har', HAR_FILE_NAME));
    const second = runtime.run(() => outputs.reserve('network-har', HAR_FILE_NAME));
    expect(first.sink.destination).not.toBe(second.sink.destination);
    expect(fs.statSync(path.dirname(first.sink.destination)).mode & 0o777).toBe(0o700);
  } finally {
    runtime.dispose();
  }
});
