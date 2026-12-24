import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { materializeRemoteArtifacts, prepareRemoteRequestArtifacts } from '../daemon-artifacts.ts';
import { createArtifactDownloadServer } from './support/artifact-download-fixtures.ts';

const REMOTE = { baseUrl: 'http://remote-mac.example.test:7777/agent-device', token: 'secret' };
const LOCAL = { token: 'secret' };
const NO_CANCELLATION = new AbortController().signal;

test('remote debug_crashes omits flags.out and records client outDir', async () => {
  const prepared = await prepareRemoteRequestArtifacts(
    {
      session: 'default',
      command: 'debug_crashes',
      positionals: [],
      flags: { out: './crashes' },
      meta: { cwd: '/repo' },
    },
    REMOTE,
    NO_CANCELLATION,
    createTestHostEnvironment(),
  );

  assert.equal(prepared.flags?.out, undefined);
  assert.equal('out' in (prepared.flags ?? {}), false);
  assert.equal(prepared.clientArtifactPaths?.outDir, path.resolve('/repo', 'crashes'));
});

test('local debug_crashes leaves --out untouched', async () => {
  const prepared = await prepareRemoteRequestArtifacts(
    {
      session: 'default',
      command: 'debug_crashes',
      positionals: [],
      flags: { out: './crashes' },
      meta: { cwd: '/repo' },
    },
    LOCAL,
    NO_CANCELLATION,
    createTestHostEnvironment(),
  );

  assert.equal(prepared.flags?.out, './crashes');
  assert.equal(prepared.clientArtifactPaths, undefined);
});

test('materializeRemoteArtifacts fills reports[].localPath from materialized files and drops traversal names', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote debug_crashes download coverage')) return;
  const tempDir = mkdtempForTestSync('agent-device-remote-crashes-');
  const outDir = path.join(tempDir, 'pulled');
  const server = createArtifactDownloadServer(
    new Map([
      ['crash-1', Buffer.from('{"bug_type":"298"}\n', 'utf8')],
      ['crash-evil', Buffer.from('nope', 'utf8')],
    ]),
  );

  try {
    const port = await listenOnLoopback(server);
    const response = await materializeRemoteArtifacts(
      { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' },
      {
        token: 'secret',
        session: 'default',
        command: 'debug_crashes',
        positionals: [],
        flags: {},
        meta: { cwd: tempDir, clientArtifactPaths: { outDir } },
      },
      {
        ok: true,
        data: {
          kind: 'debugCrashes',
          pulledCount: 2,
          reports: [
            {
              name: 'JetsamEvent-2026.ips',
              relativePath: 'Retired/JetsamEvent-2026.ips',
              category: 'jetsam',
              outcome: 'pulled',
              localPath: String.raw`/mac-daemon/C:\reports/Retired/JetsamEvent-2026.ips`,
            },
            {
              name: 'evil.ips',
              relativePath: '../../evil.ips',
              category: 'crash',
              outcome: 'pulled',
              localPath: '/mac-daemon/evil.ips',
            },
            {
              name: 'Gone.ips',
              relativePath: 'Gone.ips',
              category: 'crash',
              outcome: 'failed',
              reason: 'copy-failed',
            },
            {
              name: 'Late.ips',
              relativePath: 'Late.ips',
              category: 'crash',
              outcome: 'not-attempted',
              reason: 'deadline',
            },
          ],
          message: 'Pulled 2 of 4 crash reports (1 failed, 1 not attempted)',
          artifacts: [
            {
              field: 'crashReport',
              artifactId: 'crash-1',
              artifactType: 'crash-report',
              fileName: 'Retired/JetsamEvent-2026.ips',
            },
            {
              field: 'crashReport',
              artifactId: 'crash-evil',
              artifactType: 'crash-report',
              fileName: '../../evil.ips',
            },
          ],
        },
      },
      createTestHostEnvironment(),
      tempDir,
    );

    assert.equal(response.ok, true);
    if (!response.ok || !response.data) return;
    const downloaded = path.join(fs.realpathSync(outDir), 'Retired', 'JetsamEvent-2026.ips');
    assert.equal(fs.readFileSync(downloaded, 'utf8'), '{"bug_type":"298"}\n');
    assert.equal(fs.existsSync(path.join(tempDir, 'evil.ips')), false);
    assert.equal(response.data.outDir, outDir);
    assert.equal(response.data.pulledCount, 1);
    assert.equal(
      response.data.message,
      `Pulled 1 of 4 crash reports -> ${outDir} (2 failed, 1 not attempted)`,
    );
    const reports = response.data.reports as Array<Record<string, unknown>>;
    assert.equal(reports[0]?.localPath, downloaded);
    assert.equal('localPath' in reports[1]!, false);
    assert.deepEqual(
      reports.map(({ outcome, reason }) => [outcome, reason]),
      [
        ['pulled', undefined],
        ['failed', 'not-delivered'],
        ['failed', 'copy-failed'],
        ['not-attempted', 'deadline'],
      ],
    );
    assert.equal('crashReport' in response.data, false);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('materializeRemoteArtifacts rejects symlinked child directory and replaces symlinked final file atomically', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote debug_crashes symlink coverage')) return;
  const tempDir = mkdtempForTestSync('agent-device-remote-crashes-symlink-');
  const outDir = path.join(tempDir, 'crashes');
  const outsideDir = path.join(tempDir, 'outside');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(outDir, 'Retired'));
  const outsideVictim = path.join(outsideDir, 'victim.ips');
  fs.writeFileSync(outsideVictim, 'untouched\n', 'utf8');
  fs.symlinkSync(outsideVictim, path.join(outDir, 'Current.ips'));

  const server = createArtifactDownloadServer(
    new Map([
      ['crash-symlink-dir', Buffer.from('escape-attempt\n', 'utf8')],
      ['crash-symlink-file', Buffer.from('replaced-locally\n', 'utf8')],
    ]),
  );

  try {
    const port = await listenOnLoopback(server);
    const response = await materializeRemoteArtifacts(
      { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' },
      {
        token: 'secret',
        session: 'default',
        command: 'debug_crashes',
        positionals: [],
        flags: {},
        meta: { cwd: tempDir, clientArtifactPaths: { outDir } },
      },
      {
        ok: true,
        data: {
          kind: 'debugCrashes',
          pulledCount: 2,
          reports: [
            {
              name: 'JetsamEvent-2026.ips',
              relativePath: 'Retired/JetsamEvent-2026.ips',
              category: 'jetsam',
            },
            {
              name: 'Current.ips',
              relativePath: 'Current.ips',
              category: 'crash',
            },
          ],
          message: 'Pulled 2 crash reports',
          artifacts: [
            {
              field: 'crashReport',
              artifactId: 'crash-symlink-dir',
              artifactType: 'crash-report',
              fileName: 'Retired/JetsamEvent-2026.ips',
            },
            {
              field: 'crashReport',
              artifactId: 'crash-symlink-file',
              artifactType: 'crash-report',
              fileName: 'Current.ips',
            },
          ],
        },
      },
      createTestHostEnvironment(),
      tempDir,
    );

    assert.equal(response.ok, true);
    if (!response.ok || !response.data) return;
    assert.equal(fs.existsSync(path.join(outsideDir, 'JetsamEvent-2026.ips')), false);
    assert.equal(fs.readFileSync(outsideVictim, 'utf8'), 'untouched\n');
    const currentPath = path.join(fs.realpathSync(outDir), 'Current.ips');
    assert.equal(fs.lstatSync(currentPath).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(currentPath, 'utf8'), 'replaced-locally\n');
    const reports = response.data.reports as Array<Record<string, unknown>>;
    assert.equal('localPath' in reports[0]!, false);
    assert.equal(reports[1]?.localPath, currentPath);
    assert.deepEqual(response.data.droppedArtifacts, [
      { field: 'crashReport', reason: 'artifact_name_invalid' },
    ]);
  } finally {
    await closeLoopbackServer(server);
  }
});

const serving = (...names: string[]) =>
  createArtifactDownloadServer(new Map(names.map((name) => [name, Buffer.from(name, 'utf8')])));

/** Delivers `names` through `server` from a daemon that sends no outcomes. */
async function deliverCrashReports(outDir: string, names: string[], server: http.Server) {
  const port = await listenOnLoopback(server);
  try {
    return await materializeRemoteArtifacts(
      { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' },
      {
        token: 'secret',
        session: 'default',
        command: 'debug_crashes',
        positionals: [],
        flags: {},
        meta: { clientArtifactPaths: { outDir } },
      },
      {
        ok: true,
        data: {
          kind: 'debugCrashes',
          pulledCount: names.length,
          reports: names.map((name) => ({ name, relativePath: name, category: 'crash' })),
          artifacts: names.map((name) => ({
            field: 'crashReport',
            artifactId: name,
            artifactType: 'crash-report',
            fileName: name,
          })),
        },
      },
      createTestHostEnvironment(),
      outDir,
    );
  } finally {
    await closeLoopbackServer(server);
  }
}

test('one failed download keeps the crash reports before and after it', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote debug_crashes failed download')) return;
  const outDir = mkdtempForTestSync('agent-device-remote-crashes-partial-');

  const response = await deliverCrashReports(
    outDir,
    ['A.ips', 'B.ips', 'C.ips'],
    serving('A.ips', 'C.ips'),
  );

  assert.equal(response.ok, true);
  if (!response.ok || !response.data) return;
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['A.ips', 'C.ips']);
  assert.equal(response.data.message, `Pulled 2 of 3 crash reports -> ${outDir} (1 failed)`);
  const reports = response.data.reports as Array<Record<string, unknown>>;
  assert.deepEqual(
    reports.map(({ outcome, reason }) => [outcome, reason]),
    [
      ['pulled', undefined],
      ['failed', 'not-delivered'],
      ['pulled', undefined],
    ],
  );
  assert.match(String((response.data.warnings as string[])[0]), /Check the output directory/);
});

test('a pull with every report undelivered fails', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote debug_crashes undelivered pull')) return;
  const outDir = mkdtempForTestSync('agent-device-remote-crashes-none-');
  const undelivered = {
    code: 'COMMAND_FAILED',
    details: { reason: 'debug_crashes_none_copied' },
  };

  await expect(deliverCrashReports(outDir, ['A.ips', 'B.ips'], serving())).rejects.toMatchObject(
    undelivered,
  );

  fs.symlinkSync(mkdtempForTestSync('agent-device-outside-'), path.join(outDir, 'Retired'));
  await expect(
    deliverCrashReports(outDir, ['Retired/A.ips'], serving('Retired/A.ips')),
  ).rejects.toMatchObject(undelivered);
});

test('a timed-out download stops the pull and keeps the reports before it', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote debug_crashes stalled download')) return;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const outDir = mkdtempForTestSync('agent-device-remote-crashes-stalled-');
  const requested: Array<string | undefined> = [];
  const stallsOnB = http.createServer((request, response) => {
    requested.push(request.url);
    if (request.url === '/artifacts/B.ips') vi.runOnlyPendingTimers();
    else response.end('{}');
  });

  const response = await deliverCrashReports(outDir, ['A.ips', 'B.ips', 'C.ips'], stallsOnB);

  assert.deepEqual(requested, ['/artifacts/A.ips', '/artifacts/B.ips']);
  assert.deepEqual(fs.readdirSync(outDir), ['A.ips']);
  assert.equal(response.ok, true);
  if (!response.ok || !response.data) return;
  assert.equal(response.data.message, `Pulled 1 of 3 crash reports -> ${outDir} (2 failed)`);
  const reports = response.data.reports as Array<Record<string, unknown>>;
  assert.deepEqual(
    reports.map(({ outcome, reason }) => [outcome, reason]),
    [
      ['pulled', undefined],
      ['failed', 'not-delivered'],
      ['failed', 'not-delivered'],
    ],
  );
});
