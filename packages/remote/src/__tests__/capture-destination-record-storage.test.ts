import fs from 'node:fs';
import { test, expect, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { acquireProcessLock } from '@agent-device/host-kit/file';
import { readCurrentOwnerIdentity } from '@agent-device/host-kit/process';
import { createRequestCanceledError, REQUEST_CANCELED_REASONS } from '@agent-device/kernel/errors';
import { sendRemoteCapture } from '../capture-destination-record.ts';
import {
  captureRecordPath,
  confirmed,
  endpoint,
  request,
  success,
} from './capture-destination-fixture.ts';

test('cancels a stop while another request owns the capture record lock', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(endpoint, request('start'), stateDir, async (req) => confirmed(req));
  const release = await acquireProcessLock({
    lockDirPath: captureRecordPath(stateDir) + '.lock',
    owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
  });
  const controller = new AbortController();
  try {
    const stop = sendRemoteCapture(
      endpoint,
      request('stop'),
      stateDir,
      async () => {
        throw new Error('stop should not be sent');
      },
      controller.signal,
    );
    controller.abort();
    await expect(stop).rejects.toMatchObject({
      details: { reason: REQUEST_CANCELED_REASONS.canceled.reason },
    });
  } finally {
    await release();
  }
});

test('a canceled start reports cancellation while the record cleanup is contended', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  const canceled = createRequestCanceledError();
  let release: (() => Promise<void>) | undefined;
  const start = sendRemoteCapture(endpoint, request('start'), stateDir, async () => {
    release = await acquireProcessLock({
      lockDirPath: captureRecordPath(stateDir) + '.lock',
      owner: { ...readCurrentOwnerIdentity(), acquiredAtMs: Date.now() },
    });
    throw canceled;
  });
  try {
    await expect(start).rejects.toBe(canceled);
  } finally {
    await release?.();
  }
  const record = captureRecordPath(stateDir);
  await vi.waitFor(() => {
    expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({
      pending: [],
      certainty: 'unknown',
    });
  });
});

test('a malformed capture record refuses start and stop before dispatch', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace'),
    stateDir,
    async (req) => confirmed(req),
  );
  const file = captureRecordPath(stateDir);
  fs.writeFileSync(file, '{invalid');
  let dispatched = false;
  const send = async () => {
    dispatched = true;
    return success;
  };
  await expect(sendRemoteCapture(endpoint, request('stop'), stateDir, send)).rejects.toMatchObject({
    details: { reason: 'capture-record-invalid' },
  });
  await expect(sendRemoteCapture(endpoint, request('start'), stateDir, send)).rejects.toMatchObject(
    {
      details: { reason: 'capture-record-invalid' },
    },
  );
  expect(dispatched).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('{invalid');
});

test('an unreadable capture record refuses start and stop before dispatch', async () => {
  const stateDir = mkdtempForTestSync('capture-destination-');
  await sendRemoteCapture(
    endpoint,
    request('start', '/client/owned.trace'),
    stateDir,
    async (req) => confirmed(req),
  );
  const file = captureRecordPath(stateDir);
  fs.rmSync(file);
  fs.mkdirSync(file);
  let dispatched = false;
  const send = async () => {
    dispatched = true;
    return success;
  };
  await expect(sendRemoteCapture(endpoint, request('stop'), stateDir, send)).rejects.toMatchObject({
    details: { reason: 'capture-record-invalid' },
  });
  await expect(sendRemoteCapture(endpoint, request('start'), stateDir, send)).rejects.toMatchObject(
    { details: { reason: 'capture-record-invalid' } },
  );
  expect(dispatched).toBe(false);
});
