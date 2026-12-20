import assert from 'node:assert/strict';
import type * as ChildProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { readProcessLock } from '@agent-device/host-kit/file';
import { readProcessStartTime } from '@agent-device/host-kit/process';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import { createNativeBuildDeadline } from './deadline.ts';

/** Every process-table read of this process's own start time, whether blocking or not. */
const processTable = vi.hoisted(() => ({ ownStartTimeReads: 0, unanswered: 0 }));

// Only the POSIX `ps` read is counted, and native builds run on Apple hosts.
const windows = process.platform === 'win32';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  const isOwnStartTimeRead = (args: unknown) =>
    Array.isArray(args) &&
    args.includes(String(process.pid)) &&
    args.some((arg) => String(arg).includes('lstart='));
  return {
    ...actual,
    spawn: ((...call: Parameters<typeof actual.spawn>) => {
      if (isOwnStartTimeRead(call[1])) processTable.ownStartTimeReads += 1;
      return actual.spawn(...call);
    }) as typeof actual.spawn,
    spawnSync: ((...call: Parameters<typeof actual.spawnSync>) => {
      if (!isOwnStartTimeRead(call[1])) return actual.spawnSync(...call);
      processTable.ownStartTimeReads += 1;
      if (processTable.unanswered === 0) return actual.spawnSync(...call);
      processTable.unanswered -= 1;
      return { ...actual.spawnSync(...call), status: 1, stdout: '' };
    }) as typeof actual.spawnSync,
  };
});

let ownStartTime: string;

function refuseProcRead(file: unknown): void {
  if (String(file).startsWith('/proc/')) throw new Error('proc is hidden from this test');
}

const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(() => {
  // The read counting below observes `ps` spawns: macOS identity answers from the addon boundary,
  // which spawns nothing, so the counting model pins the POSIX process table.
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'linux' });
  // Linux answers from `/proc` first; hiding it from blocking and async reads makes every host
  // read the process table.
  const { readFileSync } = fs;
  const { readFile } = fs.promises;
  vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    refuseProcRead(file);
    return readFileSync(file, options);
  });
  vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
    refuseProcRead(file);
    return await readFile(file, options);
  });
  const startTime = readProcessStartTime(process.pid);
  assert.ok(startTime, 'the host answers for this process');
  ownStartTime = startTime;
  processTable.ownStartTimeReads = 0;
  processTable.unanswered = 0;
  // A fresh module graph, so no test inherits another's remembered identity.
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
});

async function lockRecorder() {
  const { createNativeBuildHost } = await import('./host.ts');
  const host = createNativeBuildHost(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
  const root = await mkdtempForTest('agent-device-native-build-lock-');
  return async (name: string) => {
    const lockPath = path.join(root, `${name}.lock`);
    const release = await host.acquireLock(lockPath, {
      deadline: createNativeBuildDeadline(30_000, undefined),
      description: 'test native build cache',
    });
    const reading = readProcessLock(lockPath);
    await release();
    assert.ok(reading.state === 'held', 'the acquisition publishes an owner record');
    return { pid: reading.owner.pid, startTime: reading.owner.startTime };
  };
}

test.skipIf(windows)(
  'two lock acquisitions read this process start time once and both record it',
  async () => {
    const acquire = await lockRecorder();

    const first = await acquire('first');
    assert.equal(processTable.ownStartTimeReads, 1, 'the first acquisition has to ask the host');
    const second = await acquire('second');

    assert.equal(processTable.ownStartTimeReads, 1);
    assert.deepEqual(first, { pid: process.pid, startTime: ownStartTime });
    assert.deepEqual(second, { pid: process.pid, startTime: ownStartTime });
  },
);

test.skipIf(windows)(
  'an unreadable start time is not remembered, so the host is asked again',
  async () => {
    const acquire = await lockRecorder();
    processTable.unanswered = 1;

    const first = await acquire('first');
    const second = await acquire('second');
    await acquire('third');

    assert.equal(processTable.ownStartTimeReads, 2, 'one unanswered read and one retry');
    assert.deepEqual(first, { pid: process.pid, startTime: null });
    assert.deepEqual(second, { pid: process.pid, startTime: ownStartTime });
  },
);
