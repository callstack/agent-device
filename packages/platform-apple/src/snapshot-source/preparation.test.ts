import { rm } from 'node:fs/promises';
import { expect, test, vi } from 'vitest';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import { createAdapterHost } from './adapter.fixtures.ts';
import { createSnapshotSourceDeadline } from './deadline.ts';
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
