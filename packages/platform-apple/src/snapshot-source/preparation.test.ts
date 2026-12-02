import { chmod, rm, stat } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import { createAdapterHost } from './adapter.fixtures.ts';
import { createSnapshotSourceDeadline } from './deadline.ts';
import { PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS } from './prebuilt.ts';
import {
  createSnapshotBridgePreparation,
  SNAPSHOT_BRIDGE_PREPARATION_RETRY_AFTER_MS,
} from './preparation.ts';

test('a failed package read retries after the existing preparation retry interval', async () => {
  const root = await mkdtempForTest('preparation-retry-');
  const fixture = await createAdapterHost(root);
  let clockMs = 0;
  let unreadable = true;
  const now = () => clockMs;
  const preparation = createSnapshotBridgePreparation({
    host: {
      ...fixture.host,
      readBinary: async (filePath, options) => {
        if (filePath === fixture.binaryPath && unreadable) {
          clockMs += 1_000;
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return await fixture.host.readBinary(filePath, options);
      },
    },
    producer: 'test',
    now,
  });

  const prepare = () =>
    preparation.readyBinary(createSnapshotSourceDeadline(5_000, undefined, now), 'test-deadline');
  try {
    await expect(prepare()).rejects.toMatchObject({
      failureCode: 'packaged-bridge-file-unreadable',
    });
    unreadable = false;
    clockMs = SNAPSHOT_BRIDGE_PREPARATION_RETRY_AFTER_MS;
    await expect(prepare()).rejects.toMatchObject({
      failureCode: 'packaged-bridge-file-unreadable',
    });
    expect(fixture.binaryReads).toBe(0);
    clockMs += 1_000;
    await expect(prepare()).resolves.toMatchObject({
      binarySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(fixture.binaryReads).toBe(1);
  } finally {
    await preparation.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('closing during the generation read refuses preparation before staging bytes', async () => {
  const root = await mkdtempForTest('preparation-closed-');
  const { host } = await createAdapterHost(root);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stageBridge = vi.fn(host.stageBridge);
  const preparation = createSnapshotBridgePreparation({
    host: {
      ...host,
      stat: async (filePath) => {
        entered.resolve();
        await resume.promise;
        return await host.stat(filePath);
      },
      stageBridge,
    },
    producer: 'test',
  });
  const result = preparation.readyBinary(
    createSnapshotSourceDeadline(5_000, undefined),
    'test-deadline',
  );
  try {
    await entered.promise;
    await preparation.close();
    resume.resolve();
    await expect(result).rejects.toMatchObject({ failureCode: 'source-closed' });
    expect(stageBridge).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await preparation.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('staging that finishes after the verification deadline removes the private copy immediately', async () => {
  const root = await mkdtempForTest('preparation-stage-timeout-');
  const { host } = await createAdapterHost(root);
  let clockMs = 0;
  let stagedDirectory: string | undefined;
  const now = () => clockMs;
  const preparation = createSnapshotBridgePreparation({
    host: {
      ...host,
      stageBridge: async (bytes, digest) => {
        const result = await host.stageBridge(bytes, digest);
        stagedDirectory = result.directory;
        clockMs = PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS;
        return result;
      },
    },
    producer: 'test',
    now,
  });
  try {
    await expect(
      preparation.readyBinary(createSnapshotSourceDeadline(6_000, undefined, now), 'test-deadline'),
    ).rejects.toMatchObject({ failureCode: 'packaged-bridge-deadline' });
    expect(stagedDirectory).toBeDefined();
    await expect(stat(stagedDirectory!)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await preparation.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a replaced package with the same digest reuses its verified staged bytes', async () => {
  const root = await mkdtempForTest('preparation-same-digest-');
  const fixture = await createAdapterHost(root);
  const stageBridge = vi.fn(fixture.host.stageBridge);
  const preparation = createSnapshotBridgePreparation({
    host: { ...fixture.host, stageBridge },
    producer: 'test',
  });
  const prepare = () =>
    preparation.readyBinary(createSnapshotSourceDeadline(5_000, undefined), 'test-deadline');
  try {
    const original = await prepare();
    await chmod(fixture.binaryPath, 0o700);
    await expect(prepare()).resolves.toMatchObject({
      path: original.path,
      binarySha256: original.binarySha256,
    });
    expect(fixture.binaryReads).toBe(2);
    expect(stageBridge).toHaveBeenCalledOnce();
  } finally {
    await preparation.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a newer verification publishes and removes the superseded staged copy before close', async () => {
  const root = await mkdtempForTest('preparation-stage-replaced-');
  const fixture = await createAdapterHost(root);
  const stagedDirectory = Promise.withResolvers<string>();
  const finishStaging = Promise.withResolvers<void>();
  const stageBridge = vi
    .fn(fixture.host.stageBridge)
    .mockImplementationOnce(async (bytes, digest) => {
      const staged = await fixture.host.stageBridge(bytes, digest);
      stagedDirectory.resolve(staged.directory);
      await finishStaging.promise;
      return staged;
    });
  const preparation = createSnapshotBridgePreparation({
    host: { ...fixture.host, stageBridge },
    producer: 'test',
  });
  const prepare = () =>
    preparation.readyBinary(createSnapshotSourceDeadline(5_000, undefined), 'test-deadline');
  const superseded = expect(prepare()).rejects.toMatchObject({
    failureCode: 'packaged-bridge-changed',
  });
  try {
    const directory = await stagedDirectory.promise;
    await chmod(fixture.binaryPath, 0o700);
    const current = await prepare();
    finishStaging.resolve();
    await superseded;
    await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(current.path)).resolves.toBeDefined();
    await expect(prepare()).resolves.toBe(current);
  } finally {
    finishStaging.resolve();
    await preparation.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('missing staged bytes are verified and restaged without changing the package', async () => {
  const root = await mkdtempForTest('preparation-missing-stage-');
  const fixture = await createAdapterHost(root);
  const preparation = createSnapshotBridgePreparation({ host: fixture.host, producer: 'test' });
  const prepare = () =>
    preparation.readyBinary(createSnapshotSourceDeadline(5_000, undefined), 'test-deadline');
  try {
    const original = await prepare();
    await rm(original.path);
    await expect(
      original.assertCurrent(createSnapshotSourceDeadline(5_000, undefined)),
    ).rejects.toMatchObject({ failureCode: 'packaged-bridge-changed' });
    const restaged = await prepare();
    expect(restaged.binarySha256).toBe(original.binarySha256);
    expect(restaged.path).not.toBe(original.path);
    expect(fixture.binaryReads).toBe(2);
  } finally {
    await preparation.close();
    await rm(root, { recursive: true, force: true });
  }
});
