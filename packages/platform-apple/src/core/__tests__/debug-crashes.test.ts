import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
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
  pullCrashArtifacts,
} from '../debug-crashes.ts';

const mockRunXcrun = vi.mocked(runXcrun);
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

test('classifyCrashArtifact separates app crashes, jetsam, cpu_resource, and non-crash files', () => {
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

test('pullCrashArtifacts lists and copies physical device crashes including Retired/ and jetsam', async () => {
  const cwd = await mkdtempForTest('agent-device-debug-crashes-dev-');
  const outDir = path.join(cwd, 'pulled');
  const payload = {
    info: { jsonVersion: 5 },
    result: {
      files: [
        entry('DemoApp-crash.ips', '2026-12-20T12:00:00Z', 1200),
        entry('Retired/JetsamEvent-mem.ips', '2026-12-20T11:30:00Z', 2200),
        entry('DemoShare.cpu_resource-2026.ips', '2026-12-20T11:00:00Z', 900),
        entry('OtherApp-old.ips', '2026-12-19T00:00:00Z', 800),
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

  const listOnly = await pullCrashArtifacts({
    cwd,
    udid: 'DEVICE-UDID-1',
    since: '2026-12-20T00:00:00Z',
  });
  assert.equal(listOnly.source, 'device');
  assert.equal(listOnly.matchedCount, 1);
  assert.equal(listOnly.pulledCount, 0);
  assert.deepEqual(
    listOnly.artifacts.map((item) => item.relativePath),
    ['DemoApp-crash.ips'],
  );
  assert.equal(listOnly.warnings?.[0], 'Skipped 1 crash log entry with unsafe relative paths.');

  mockRunXcrun.mockClear();
  const pulled = await pullCrashArtifacts({
    cwd,
    udid: 'DEVICE-UDID-1',
    includeJetsam: true,
    since: '2026-12-20T00:00:00Z',
    limit: 2,
    out: outDir,
  });
  assert.equal(pulled.matchedCount, 3);
  assert.equal(pulled.pulledCount, 2);
  const copyCalls = mockRunXcrun.mock.calls.filter(([args]) => args[2] === 'copy');
  assert.deepEqual(
    copyCalls.map(([args]) => args),
    [
      [
        'devicectl',
        'device',
        'copy',
        'from',
        '--device',
        'DEVICE-UDID-1',
        '--domain-type',
        'systemCrashLogs',
        '--source',
        'DemoApp-crash.ips',
        '--destination',
        path.join(outDir, 'DemoApp-crash.ips'),
      ],
      [
        'devicectl',
        'device',
        'copy',
        'from',
        '--device',
        'DEVICE-UDID-1',
        '--domain-type',
        'systemCrashLogs',
        '--source',
        'Retired/JetsamEvent-mem.ips',
        '--destination',
        path.join(outDir, 'Retired', 'JetsamEvent-mem.ips'),
      ],
    ],
  );
});

test('pullCrashArtifacts surfaces devicectl failure with COMMAND_FAILED and hint', async () => {
  const cwd = await mkdtempForTest('agent-device-debug-crashes-fail-');
  mockRunXcrun.mockResolvedValue({
    exitCode: 1,
    stdout: '',
    stderr: 'Device must be paired before querying files.',
  });
  await expect(pullCrashArtifacts({ cwd, udid: 'DEVICE-UDID-1' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'Failed to list crash logs on iOS device',
    details: expect.objectContaining({
      deviceId: 'DEVICE-UDID-1',
      hint: expect.stringContaining('Pair the iOS device'),
    }),
  });
});

test('pullCrashArtifacts discovers, filters, sorts, and copies simulator DiagnosticReports', async () => {
  const cwd = await mkdtempForTest('agent-device-debug-crashes-sim-');
  const homeDir = path.join(cwd, 'home');
  const reportsDir = path.join(homeDir, 'Library', 'Logs', 'DiagnosticReports');
  const outDir = path.join(cwd, 'out');
  await fs.mkdir(path.join(reportsDir, 'Retired'), { recursive: true });
  const fixtures: Array<[string, string, string]> = [
    ['DemoApp(1)-old.ips', '{"bug_type":"309"}\n', '2026-12-20T09:00:00Z'],
    ['DemoApp-old.ips', '{"bug_type":"309"}\n', '2026-12-20T10:00:00Z'],
    ['DemoApp.cpu_resource-mid.ips', '{"bug_type":"202"}\n', '2026-12-20T11:00:00Z'],
    ['Retired/JetsamEvent-new.ips', '{"bug_type":"298"}\n', '2026-12-20T12:00:00Z'],
    ['ignore.plist', 'ignored\n', '2026-12-20T13:00:00Z'],
  ];
  for (const [rel, body, iso] of fixtures) {
    const filePath = path.join(reportsDir, rel);
    await fs.writeFile(filePath, body);
    await fs.utimes(filePath, new Date(iso), new Date(iso));
  }

  const result = await pullCrashArtifacts({
    cwd,
    homeDir,
    includeJetsam: true,
    match: '^(DemoApp|Jetsam)',
    limit: 2,
    out: 'out',
  });
  assert.equal(result.source, 'simulator');
  assert.equal(result.matchedCount, 4);
  assert.equal(result.pulledCount, 2);
  assert.deepEqual(
    result.artifacts.map((item) => item.relativePath),
    ['Retired/JetsamEvent-new.ips', 'DemoApp.cpu_resource-mid.ips'],
  );
  assert.equal(
    await fs.readFile(path.join(outDir, 'Retired', 'JetsamEvent-new.ips'), 'utf8'),
    '{"bug_type":"298"}\n',
  );

  const fallback = await pullCrashArtifacts({
    cwd,
    homeDir,
    includeJetsam: true,
    match: 'demoapp(',
  });
  assert.deepEqual(
    fallback.artifacts.map((item) => item.relativePath),
    ['DemoApp(1)-old.ips'],
  );

  const missing = await pullCrashArtifacts({ cwd, homeDir: path.join(cwd, 'no-such-home') });
  assert.deepEqual(missing.artifacts, []);
});

test('pullCrashArtifacts rejects invalid platform, since, and limit options', async () => {
  const cwd = await mkdtempForTest('agent-device-debug-crashes-args-');
  await expect(
    pullCrashArtifacts({ cwd, homeDir: cwd, platform: 'android' }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  await expect(
    pullCrashArtifacts({ cwd, homeDir: cwd, since: 'not-a-date' }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(pullCrashArtifacts({ cwd, homeDir: cwd, limit: 0 })).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
  await expect(pullCrashArtifacts({ cwd, homeDir: cwd, limit: 201 })).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
});

test('pullCrashArtifacts adds a simulator guidance hint when CoreDevice cannot find a device', async () => {
  const cwd = await mkdtempForTest('agent-device-debug-crashes-notfound-');
  mockRunXcrun.mockResolvedValue({
    exitCode: 1,
    stdout: '',
    stderr: 'ERROR: Unable to find a device matching SIM-UDID-1234.',
  });
  await expect(pullCrashArtifacts({ cwd, udid: 'SIM-UDID-1234' })).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: expect.objectContaining({
      hint: expect.stringContaining('simulator UDID'),
    }),
  });
});
