import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runCmd } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { mkdtempForTest } from '@agent-device/test-kit';

vi.mock('../tool-provider.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tool-provider.ts')>();
  return { ...actual, runXcrun: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })) };
});

import { runXcrun } from '../tool-provider.ts';
import {
  classifyCrashArtifact,
  isSafeRelativeCrashPath,
  parseDevicectlCrashFilesPayload,
  pullPhysicalIosCrashArtifacts,
} from '../debug-crashes.ts';

const mockRunXcrun = vi.mocked(runXcrun);
const physicalIosDevice: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'DEVICE-UDID-1',
  name: 'iPhone',
  kind: 'device',
  booted: true,
};
const entry = (relativePath: string, lastModDate?: string, size?: number, isDirectory = false) => ({
  name: path.posix.basename(relativePath),
  relativePath,
  resources: { isDirectory, ...(size === undefined ? {} : { size }) },
  ...(lastModDate ? { metadata: { lastModDate } } : {}),
});

beforeEach(() => {
  mockRunXcrun.mockReset();
  mockRunXcrun.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
});

afterEach(() => {
  vi.useRealTimers();
});

const COPIED = { exitCode: 0, stdout: '', stderr: '' };
const failed = (stderr: string) => ({ exitCode: 1, stdout: '', stderr });
type CopyResult = typeof COPIED;
/** Captured from devicectl on a physical iPhone, with the report name replaced. */
const MISSING_REPORT =
  'ERROR: Failed to retrieve the file node for B.ips (com.apple.dt.CoreDeviceError error 7000 (0x1B58))';

/**
 * Lists `names` newest first and answers each copy with `copy`, saving the file when it succeeds.
 * Returns the sources it was asked to copy.
 */
function stubCrashPhone(
  names: string[],
  copy: (source: string, timeoutMs: number) => CopyResult | Promise<CopyResult>,
): string[] {
  const attempted: string[] = [];
  mockRunXcrun.mockImplementation(async (args, options) => {
    if (args[2] === 'info') {
      const files = names.map((name, index) =>
        entry(name, new Date(Date.UTC(2026, 11, 20, 12, 0, -index)).toISOString()),
      );
      const jsonPath = args[args.indexOf('--json-output') + 1]!;
      await fs.writeFile(jsonPath, JSON.stringify({ result: { files } }), 'utf8');
      return COPIED;
    }
    const source = args[args.indexOf('--source') + 1]!;
    attempted.push(source);
    const result = await copy(source, options!.timeoutMs!);
    if (result.exitCode === 0) {
      await fs.writeFile(args[args.indexOf('--destination') + 1]!, source, 'utf8');
    } else if (result.stderr === MISSING_REPORT) {
      const error = { domain: 'com.apple.dt.CoreDeviceError', code: 7000 };
      await fs.writeFile(args[args.indexOf('--json-output') + 1]!, JSON.stringify({ error }));
    }
    return result;
  });
  return attempted;
}

const outcomes = (reports: ReadonlyArray<{ outcome: string; reason?: string }>) =>
  reports.map((report) => [report.outcome, ...(report.reason ? [report.reason] : [])].join(':'));

test('isSafeRelativeCrashPath accepts flat and Retired/ paths and rejects traversal', () => {
  assert.equal(isSafeRelativeCrashPath('DemoApp-2026-12-20.ips'), true);
  assert.equal(isSafeRelativeCrashPath('Retired/JetsamEvent-2026-12-20.ips'), true);
  for (const unsafe of [
    '',
    '/etc/passwd',
    '../escape.ips',
    'Retired/../../escape.ips',
    'Retired/./Demo.ips',
    String.raw`Retired\Demo.ips`,
    'Demo\0.ips',
    'Retired//Demo.ips',
  ]) {
    assert.equal(isSafeRelativeCrashPath(unsafe), false, unsafe);
  }
});

test('classifyCrashArtifact includes app crashes, jetsam, and cpu_resource while excluding non-crash logs', () => {
  assert.equal(classifyCrashArtifact('DemoApp-2026.ips'), 'crash');
  assert.equal(classifyCrashArtifact('DemoApp-2026.crash'), 'crash');
  assert.equal(classifyCrashArtifact('JetsamEvent-2026.ips'), 'jetsam');
  assert.equal(classifyCrashArtifact('DemoWidget.cpu_resource-2026.ips'), 'cpu');
  assert.equal(classifyCrashArtifact('Analytics-2026-12-20-000000.ips'), null);
  assert.equal(classifyCrashArtifact('ResetCounter-2026-12-20.ips'), null);
  assert.equal(classifyCrashArtifact('stacks+Demo-2026-12-20.ips'), null);
  assert.equal(classifyCrashArtifact('Demo.wakeups_resource-2026.ips'), null);
  assert.equal(classifyCrashArtifact('DemoApp.plist'), null);
  assert.equal(classifyCrashArtifact('Retired'), null);
});

test('parseDevicectlCrashFilesPayload handles JSON v5 metadata.lastModDate, Retired/, and unsafe paths', () => {
  assert.throws(
    () => parseDevicectlCrashFilesPayload({ info: { jsonVersion: 5 }, result: {} }),
    /Unsupported iOS device crash log listing payload/,
  );
  const parsed = parseDevicectlCrashFilesPayload({
    info: { jsonVersion: 5 },
    result: {
      files: [
        entry('Retired', undefined, undefined, true),
        entry('DemoApp-old.ips', '2026-12-20T10:00:00Z', 1024),
        {
          name: 'JetsamEvent-new.ips',
          relativePath: 'Retired/JetsamEvent-new.ips',
          resources: { isDirectory: false },
          metadata: { lastModDate: '2026-12-20T12:00:00Z', size: 2048 },
        },
        entry('Retired/DemoApp-mid.ips', '2026-12-20T11:00:00Z', 512),
        entry('../../evil.ips', '2026-12-20T13:00:00Z'),
        entry('../../notes.txt', '2026-12-20T13:00:00Z'),
        entry('Analytics-2026-12-20.ips', '2026-12-20T13:00:00Z'),
        entry('notes.txt', '2026-12-20T13:00:00Z'),
        entry('DemoApp-undated.ips'),
      ],
    },
  });
  assert.equal(parsed.skippedUnsafeCount, 1);
  assert.deepEqual(
    parsed.artifacts.map((item) => [item.relativePath, item.category, item.sizeBytes]),
    [
      ['Retired/JetsamEvent-new.ips', 'jetsam', 2048],
      ['Retired/DemoApp-mid.ips', 'crash', 512],
      ['DemoApp-old.ips', 'crash', 1024],
      ['DemoApp-undated.ips', 'crash', undefined],
    ],
  );
});

test('pullPhysicalIosCrashArtifacts lists, filters with match/limit, and copies crash and Jetsam reports', async () => {
  const cwd = await mkdtempForTest('agent-device-debug-crashes-dev-');
  const outDir = path.join(cwd, 'pulled');
  const payload = {
    info: { jsonVersion: 5 },
    result: {
      files: [
        entry('DemoApp-crash.ips', '2026-12-20T12:00:00Z', 1200),
        entry('Retired/JetsamEvent-mem.ips', '2026-12-20T11:30:00Z', 2200),
        entry('DemoShare.cpu_resource-2026.ips', '2026-12-20T11:00:00Z', 900),
        entry('DemoApp(1)-old.ips', '2026-12-19T00:00:00Z', 800),
        entry('Analytics-2026-12-20.ips', '2026-12-20T14:00:00Z', 100),
        entry('../bad.ips', '2026-12-20T15:00:00Z'),
      ],
    },
  };
  mockRunXcrun.mockImplementation(async (args) => {
    const idx = args.indexOf('--json-output');
    if (args[1] === 'device' && args[2] === 'info' && idx >= 0) {
      await fs.writeFile(args[idx + 1]!, JSON.stringify(payload), 'utf8');
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  });

  const listAll = await pullPhysicalIosCrashArtifacts(physicalIosDevice, {});
  assert.equal(listAll.deviceId, 'DEVICE-UDID-1');
  assert.equal(listAll.matchedCount, 4);
  assert.equal(listAll.pulledCount, 0);
  assert.deepEqual(
    listAll.reports.map((item) => [item.relativePath, item.category]),
    [
      ['DemoApp-crash.ips', 'crash'],
      ['Retired/JetsamEvent-mem.ips', 'jetsam'],
      ['DemoShare.cpu_resource-2026.ips', 'cpu'],
      ['DemoApp(1)-old.ips', 'crash'],
    ],
  );
  assert.equal(listAll.warnings?.[0], 'Skipped 1 crash log entry with unsafe relative paths.');

  const jetsamOnly = await pullPhysicalIosCrashArtifacts(physicalIosDevice, {
    match: 'JetsamEvent',
  });
  assert.deepEqual(
    jetsamOnly.reports.map((item) => item.relativePath),
    ['Retired/JetsamEvent-mem.ips'],
  );

  const substringFallback = await pullPhysicalIosCrashArtifacts(physicalIosDevice, {
    match: 'demoapp(',
  });
  assert.deepEqual(
    substringFallback.reports.map((item) => item.relativePath),
    ['DemoApp(1)-old.ips'],
  );

  mockRunXcrun.mockClear();
  const pulled = await pullPhysicalIosCrashArtifacts(physicalIosDevice, {
    limit: 2,
    outDir,
  });
  assert.equal(pulled.matchedCount, 4);
  assert.equal(pulled.pulledCount, 2);
  assert.equal(pulled.outDir, outDir);
  const copyCalls = mockRunXcrun.mock.calls.filter(([args]) => args[2] === 'copy');
  assert.deepEqual(
    copyCalls.map(([args]) => args.slice(0, args.indexOf('--json-output'))),
    [
      [
        'devicectl',
        'device',
        'copy',
        'from',
        '--device',
        'DEVICE-UDID-1',
        '--source',
        'DemoApp-crash.ips',
        '--destination',
        path.join(outDir, 'DemoApp-crash.ips'),
        '--domain-type',
        'systemCrashLogs',
      ],
      [
        'devicectl',
        'device',
        'copy',
        'from',
        '--device',
        'DEVICE-UDID-1',
        '--source',
        'Retired/JetsamEvent-mem.ips',
        '--destination',
        path.join(outDir, 'Retired', 'JetsamEvent-mem.ips'),
        '--domain-type',
        'systemCrashLogs',
      ],
    ],
  );
});

test('pullPhysicalIosCrashArtifacts surfaces devicectl failure with COMMAND_FAILED and hint', async () => {
  mockRunXcrun.mockResolvedValue({
    exitCode: 1,
    stdout: '',
    stderr: 'Device must be paired before querying files.',
  });
  await expect(pullPhysicalIosCrashArtifacts(physicalIosDevice, {})).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'Failed to list crash logs on iOS device',
    details: expect.objectContaining({
      deviceId: 'DEVICE-UDID-1',
      hint: expect.stringContaining('Pair the iOS device'),
    }),
  });
});

test('pullPhysicalIosCrashArtifacts rejects invalid limit options', async () => {
  await expect(
    pullPhysicalIosCrashArtifacts(physicalIosDevice, { limit: 0 }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
  await expect(
    pullPhysicalIosCrashArtifacts(physicalIosDevice, { limit: 201 }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
});

test('a report that fails alone leaves the others pulled and on disk', async () => {
  const outDir = await mkdtempForTest('agent-device-debug-crashes-partial-');
  const attempted = stubCrashPhone(['A.ips', 'B.ips', 'C.ips'], (source) =>
    source === 'B.ips' ? failed(MISSING_REPORT) : COPIED,
  );

  const result = await pullPhysicalIosCrashArtifacts(physicalIosDevice, { outDir });

  assert.deepEqual(attempted, ['A.ips', 'B.ips', 'C.ips']);
  assert.deepEqual(outcomes(result.reports), ['pulled', 'failed:copy-failed', 'pulled']);
  assert.deepEqual((await fs.readdir(outDir)).sort(), ['A.ips', 'C.ips']);
  assert.equal(result.pulledCount, 2);
  assert.equal(result.message, `Pulled 2 of 3 crash reports -> ${outDir} (1 failed)`);
  assert.deepEqual(result.warnings, [
    'That file may not exist on the iOS device, or its transfer failed. Check the path or list the current files, then retry.',
  ]);
});

test('one deadline bounds every copy and leaves the rest not attempted', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const outDir = await mkdtempForTest('agent-device-debug-crashes-deadline-');
  const timeouts: number[] = [];
  stubCrashPhone(['A.ips', 'B.ips', 'C.ips'], async (source, timeoutMs) => {
    timeouts.push(timeoutMs);
    vi.setSystemTime(Date.now() + (source === 'A.ips' ? 18_000 : timeoutMs));
    if (source === 'A.ips') return COPIED;
    // A real timeout, so the pull reads the error the command runner raises.
    return await runCmd(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 1 });
  });

  const result = await pullPhysicalIosCrashArtifacts(physicalIosDevice, {
    outDir,
    deadlineAtMs: Date.now() + 25_000,
  });

  assert.deepEqual(timeouts, [20_000, 7_000]);
  assert.deepEqual(outcomes(result.reports), [
    'pulled',
    'failed:copy-timed-out',
    'not-attempted:deadline',
  ]);
  assert.match(result.warnings?.[0] ?? '', /--match or a smaller --limit/);
});

test('a pull that copies nothing fails with a typed reason, each outcome, and a next step', async () => {
  const outDir = await mkdtempForTest('agent-device-debug-crashes-none-');
  stubCrashPhone(['A.ips', 'B.ips'], () => failed('The device is locked.'));

  await expect(pullPhysicalIosCrashArtifacts(physicalIosDevice, { outDir })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      reason: 'debug_crashes_none_copied',
      hint: 'Unlock the device and retry.',
      stderr: 'The device is locked.',
      reports: [
        { relativePath: 'A.ips', outcome: 'failed', reason: 'copy-failed' },
        { relativePath: 'B.ips', outcome: 'failed', reason: 'copy-failed' },
      ],
    },
  });
});

test('a pull whose --match selects nothing succeeds and says so', async () => {
  const outDir = await mkdtempForTest('agent-device-debug-crashes-no-match-');
  const attempted = stubCrashPhone(['A.ips'], () => COPIED);

  const result = await pullPhysicalIosCrashArtifacts(physicalIosDevice, { outDir, match: 'Demo' });

  assert.deepEqual(attempted, []);
  assert.equal(result.pulledCount, 0);
  assert.equal(result.message, 'No matching crash reports; nothing was copied');
  assert.equal(result.warnings, undefined);
});

test.each(['succeeds', 'fails'])('cancellation wins when the last copy %s', async (ending) => {
  const outDir = await mkdtempForTest('agent-device-debug-crashes-cancel-');
  const controller = new AbortController();
  const reason = new Error('canceled');
  stubCrashPhone(['A.ips', 'B.ips'], (source) => {
    if (source === 'B.ips') controller.abort(reason);
    return source === 'B.ips' && ending === 'fails' ? failed('terminated') : COPIED;
  });

  await expect(
    pullPhysicalIosCrashArtifacts(physicalIosDevice, { outDir }, { signal: controller.signal }),
  ).rejects.toBe(reason);
});
