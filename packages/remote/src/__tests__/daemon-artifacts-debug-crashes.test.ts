import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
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

test('remote debug_crashes redirects --out to a daemon temp dir and records client outDir', async () => {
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

  assert.ok(String(prepared.flags?.out).startsWith('/tmp/agent-device-debug-crashes-'));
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

test('materializeRemoteArtifacts writes crash reports under outDir and drops traversal names', async (t) => {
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
        flags: { out: '/tmp/agent-device-debug-crashes-1' },
        meta: { cwd: tempDir, clientArtifactPaths: { outDir } },
      },
      {
        ok: true,
        data: {
          kind: 'debugCrashes',
          outDir,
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
    const downloaded = path.join(outDir, 'Retired', 'JetsamEvent-2026.ips');
    assert.equal(fs.readFileSync(downloaded, 'utf8'), '{"bug_type":"298"}\n');
    assert.equal(fs.existsSync(path.join(tempDir, 'evil.ips')), false);
  } finally {
    await closeLoopbackServer(server);
  }
});
