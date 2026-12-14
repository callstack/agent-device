import type { DaemonResponse } from '@agent-device/kernel/contracts';
import { expect, test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createDaemonHttpServer } from '../http/http-server.ts';
import {
  cleanupDownloadableArtifact,
  listDownloadableArtifacts,
} from '../../resources/artifact-tracking.ts';
import { runCmdSync, withCommandExecutorOverride } from '@agent-device/host-kit/command';
import {
  closeLoopbackServer,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { trackTestArtifact } from '../../__tests__/support/track-test-artifact.ts';

/** More than a socket takes while its client reads nothing, and little enough that the daemon reads it all. */
const HAR_TEXT = '{"log":{"version":"1.2"}}';
const UNREACHED_LIFETIME_MS = 60_000;
const STALLED_DOWNLOAD_BYTES = 600_000;
const STALLED_LIFETIME_MS = 500;

type ArtifactInventoryResponse = {
  artifacts: Array<{
    id: string;
    artifactType?: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
    createdAt: string;
    expiresAt: string;
  }>;
};

test('downloadable artifact inventory is filtered by tenant', async () => {
  const tempDir = mkdtempForTestSync('agent-device-artifacts-tenants-');
  const publicPath = path.join(tempDir, 'public.txt');
  const tenantAPath = path.join(tempDir, 'tenant-a.txt');
  const tenantBPath = path.join(tempDir, 'tenant-b.txt');
  fs.writeFileSync(publicPath, 'public');
  fs.writeFileSync(tenantAPath, 'tenant-a');
  fs.writeFileSync(tenantBPath, 'tenant-b');
  const artifactIds = [
    trackTestArtifact({
      artifactPath: publicPath,
      artifactType: 'test-public-file',
      fileName: 'public.txt',
    }),
    trackTestArtifact({
      artifactPath: tenantAPath,
      tenantId: 'tenant-a',
      artifactType: 'test-tenant-file',
      fileName: 'tenant-a.txt',
    }),
    trackTestArtifact({
      artifactPath: tenantBPath,
      tenantId: 'tenant-b',
      artifactType: 'test-tenant-file',
      fileName: 'tenant-b.txt',
    }),
  ];

  try {
    assert.deepEqual(
      (await listDownloadableArtifacts({}, process.env)).map((artifact) => artifact.filename),
      ['public.txt'],
    );
    assert.deepEqual(
      (await listDownloadableArtifacts({ tenantId: 'tenant-a' }, process.env)).map(
        (artifact) => artifact.filename,
      ),
      ['tenant-a.txt'],
    );
    assert.deepEqual(
      (await listDownloadableArtifacts({ tenantId: 'tenant-b' }, process.env)).map(
        (artifact) => artifact.filename,
      ),
      ['tenant-b.txt'],
    );
  } finally {
    for (const artifactId of artifactIds) {
      cleanupDownloadableArtifact(artifactId);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('downloadable artifact inventory skips directory artifacts that fail to archive', async () => {
  const tempDir = mkdtempForTestSync('agent-device-artifacts-archive-error-');
  const filePath = path.join(tempDir, 'report.json');
  const tracePath = path.join(tempDir, '--profile.trace');
  fs.writeFileSync(filePath, '{}\n');
  fs.mkdirSync(tracePath, { recursive: true });
  fs.writeFileSync(path.join(tracePath, 'metadata.json'), '{}\n');
  const artifactIds = [
    trackTestArtifact({
      artifactPath: filePath,
      artifactType: 'test-report',
      fileName: 'report.json',
    }),
    trackTestArtifact({
      artifactPath: tracePath,
      artifactType: 'trace-log',
      fileName: 'profile.trace',
    }),
  ];

  try {
    const artifacts = await withCommandExecutorOverride(
      (cmd) => {
        if (cmd !== 'tar') return undefined;
        throw new Error('tar unavailable');
      },
      async () => await listDownloadableArtifacts({}, process.env),
    );
    assert.deepEqual(
      artifacts.map((artifact) => artifact.filename),
      ['report.json'],
    );
  } finally {
    for (const artifactId of artifactIds) {
      cleanupDownloadableArtifact(artifactId);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('daemon artifact inventory exposes directory artifacts as tar.gz downloads', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const tempDir = mkdtempForTestSync('agent-device-artifacts-directory-');
  const tracePath = path.join(tempDir, '--profile.trace');
  fs.mkdirSync(tracePath, { recursive: true });
  fs.writeFileSync(path.join(tracePath, 'metadata.json'), '{"ok":true}\n');
  const artifactId = trackTestArtifact({
    artifactPath: tracePath,
    artifactType: 'trace-log',
    fileName: 'profile.trace',
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const auth = { authorization: 'Bearer daemon-secret' };

    const inventory = await fetch(`${baseUrl}/artifacts`, { headers: auth });
    assert.equal(inventory.status, 200);
    const body = (await inventory.json()) as ArtifactInventoryResponse;
    const artifact = body.artifacts.find((entry) => entry.id === artifactId);
    assert.ok(artifact, `expected ${artifactId} in artifact inventory`);
    assert.equal(artifact.filename, 'profile.trace.tar.gz');
    assert.equal(artifact.mimeType, 'application/gzip');
    assert.ok(artifact.sizeBytes > 0);

    const consumingDownload = await fetch(
      `${baseUrl}/artifacts/${encodeURIComponent(artifactId)}?download=1`,
      {
        headers: auth,
      },
    );
    assert.equal(consumingDownload.status, 200);
    assert.equal(consumingDownload.headers.get('content-type'), 'application/gzip');
    assert.equal(consumingDownload.headers.get('content-length'), String(artifact.sizeBytes));
    assert.match(
      consumingDownload.headers.get('content-disposition') ?? '',
      /profile\.trace\.tar\.gz/,
    );
    const archivePath = path.join(tempDir, 'downloaded.tar.gz');
    fs.writeFileSync(archivePath, Buffer.from(await consumingDownload.arrayBuffer()));
    const entries = runCmdSync('tar', ['-tzf', archivePath]).stdout;
    assert.match(entries, /--profile\.trace\/metadata\.json/);

    await waitFor(() => !fs.existsSync(tracePath));
    assert.equal(fs.existsSync(tracePath), false);
    const inventoryAfterConsume = await fetch(`${baseUrl}/artifacts`, { headers: auth });
    const consumedBody = (await inventoryAfterConsume.json()) as ArtifactInventoryResponse;
    assert.equal(
      consumedBody.artifacts.some((entry) => entry.id === artifactId),
      false,
    );
  } finally {
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('daemon artifact download names a non-ASCII file', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const tempDir = mkdtempForTestSync('agent-device-artifacts-unicode-');
  const artifactPath = path.join(tempDir, 'shot.png');
  fs.writeFileSync(artifactPath, 'png-body');
  const artifactId = trackTestArtifact({
    artifactPath,
    artifactType: 'screenshot',
    fileName: "截图 (1)'.png",
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const download = await fetch(
      `http://127.0.0.1:${port}/artifacts/${encodeURIComponent(artifactId)}`,
      { headers: { authorization: 'Bearer daemon-secret' } },
    );
    assert.equal(download.status, 200);
    assert.equal(
      download.headers.get('content-disposition'),
      `attachment; filename="__ (1)'.png"; filename*=UTF-8''%E6%88%AA%E5%9B%BE%20%281%29%27.png`,
    );
    assert.equal(await download.text(), 'png-body');
  } finally {
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('daemon artifact inventory lists artifacts and downloads consume them', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const tempDir = mkdtempForTestSync('agent-device-artifacts-http-');
  const artifactPath = path.join(tempDir, 'shot.png');
  fs.writeFileSync(artifactPath, 'png-body');
  const artifactId = trackTestArtifact({
    artifactPath,
    artifactType: 'screenshot',
    fileName: 'shot.png',
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const auth = { authorization: 'Bearer daemon-secret' };

    const inventory = await fetch(`${baseUrl}/artifacts`, { headers: auth });
    assert.equal(inventory.status, 200);
    const body = (await inventory.json()) as ArtifactInventoryResponse;
    const artifact = body.artifacts.find((entry) => entry.id === artifactId);
    assert.ok(artifact, `expected ${artifactId} in artifact inventory`);
    assert.equal(artifact.artifactType, 'screenshot');
    assert.equal(artifact.filename, 'shot.png');
    assert.equal(artifact.mimeType, 'application/octet-stream');
    assert.equal(artifact.sizeBytes, 'png-body'.length);
    assert.ok(Date.parse(artifact.createdAt));
    assert.ok(Date.parse(artifact.expiresAt));

    const consumingDownload = await fetch(
      `${baseUrl}/artifacts/${encodeURIComponent(artifactId)}`,
      {
        headers: auth,
      },
    );
    assert.equal(consumingDownload.status, 200);
    assert.equal(await consumingDownload.text(), 'png-body');
    await waitFor(() => !fs.existsSync(artifactPath));

    const inventoryAfterConsume = await fetch(`${baseUrl}/artifacts`, { headers: auth });
    const consumedBody = (await inventoryAfterConsume.json()) as ArtifactInventoryResponse;
    assert.equal(
      consumedBody.artifacts.some((entry) => entry.id === artifactId),
      false,
    );
  } finally {
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('daemon artifact downloads can keep the source file while consuming the inventory entry', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const tempDir = mkdtempForTestSync('agent-device-artifacts-retain-file-');
  const artifactPath = path.join(tempDir, 'runner-output.txt');
  fs.writeFileSync(artifactPath, 'runner-output');
  const artifactId = trackTestArtifact({
    artifactPath,
    artifactType: 'runner-output',
    fileName: 'runner-output.txt',
    deleteAfterDownload: false,
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const auth = { authorization: 'Bearer daemon-secret' };

    const inventory = await fetch(`${baseUrl}/artifacts`, { headers: auth });
    assert.equal(inventory.status, 200);
    const body = (await inventory.json()) as ArtifactInventoryResponse;
    assert.ok(body.artifacts.some((entry) => entry.id === artifactId));

    const consumingDownload = await fetch(
      `${baseUrl}/artifacts/${encodeURIComponent(artifactId)}`,
      {
        headers: auth,
      },
    );
    assert.equal(consumingDownload.status, 200);
    assert.equal(await consumingDownload.text(), 'runner-output');
    assert.equal(fs.existsSync(artifactPath), true);

    await waitFor(async () => {
      const inventoryAfterConsume = await fetch(`${baseUrl}/artifacts`, { headers: auth });
      const consumedBody = (await inventoryAfterConsume.json()) as ArtifactInventoryResponse;
      return !consumedBody.artifacts.some((entry) => entry.id === artifactId);
    });
  } finally {
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('daemon artifact downloads can be forced retained by server option', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const tempDir = mkdtempForTestSync('agent-device-artifacts-retain-all-');
  const artifactPath = path.join(tempDir, 'session-log.txt');
  fs.writeFileSync(artifactPath, 'log-body');
  const artifactId = trackTestArtifact({
    artifactPath,
    artifactType: 'session-log',
    fileName: 'session-log.txt',
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    retainArtifacts: true,
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const auth = { authorization: 'Bearer daemon-secret' };

    const bareDownload = await fetch(`${baseUrl}/artifacts/${encodeURIComponent(artifactId)}`, {
      headers: auth,
    });
    assert.equal(bareDownload.status, 200);
    assert.equal(await bareDownload.text(), 'log-body');
    assert.equal(fs.existsSync(artifactPath), true);

    const secondDownload = await fetch(`${baseUrl}/artifacts/${encodeURIComponent(artifactId)}`, {
      headers: auth,
    });
    assert.equal(secondDownload.status, 200);
    assert.equal(await secondDownload.text(), 'log-body');
    assert.equal(fs.existsSync(artifactPath), true);

    const inventoryAfterDownloads = await fetch(`${baseUrl}/artifacts`, { headers: auth });
    const body = (await inventoryAfterDownloads.json()) as ArtifactInventoryResponse;
    assert.ok(body.artifacts.some((entry) => entry.id === artifactId));
  } finally {
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a single-use output leaves the disk at its deadline while its client never reads', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const artifactPath = path.join(mkdtempForTestSync('agent-device-artifacts-stalled-'), 'a.har');
  fs.writeFileSync(artifactPath, Buffer.alloc(STALLED_DOWNLOAD_BYTES));
  const artifactId = trackTestArtifact({
    artifactPath,
    artifactType: 'network-har',
    fileName: 'network.har',
    singleUse: { lifetimeMs: STALLED_LIFETIME_MS },
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });
  const client = net.connect({ host: '127.0.0.1', port: await listenOnLoopback(server) });
  client.on('error', () => {});
  client.pause();
  try {
    client.write(
      `GET /artifacts/${artifactId} HTTP/1.1\r\nhost: daemon\r\nauthorization: Bearer daemon-secret\r\n\r\n`,
    );
    await expect
      .poll(() => fs.existsSync(artifactPath), { timeout: STALLED_LIFETIME_MS * 5 })
      .toBe(false);
  } finally {
    client.destroy();
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
  }
});

test('a single-use output outlives a client that drops before the daemon has sent it whole', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const artifactPath = path.join(mkdtempForTestSync('agent-device-artifacts-dropped-'), 'a.har');
  fs.writeFileSync(artifactPath, HAR_TEXT);
  const artifactId = trackTestArtifact({
    artifactPath,
    artifactType: 'network-har',
    fileName: 'network.har',
    singleUse: { lifetimeMs: UNREACHED_LIFETIME_MS },
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });
  // The first connection takes what the daemon writes, hands nothing to the network, and then breaks.
  const firstWrite = new Promise<void>((resolve) => {
    server.once('connection', (socket) => {
      socket._writev = undefined;
      socket._write = () => {
        socket.destroy();
        resolve();
      };
    });
  });
  const port = await listenOnLoopback(server);
  const download = () =>
    fetch(`http://127.0.0.1:${port}/artifacts/${artifactId}`, {
      headers: { authorization: 'Bearer daemon-secret', connection: 'close' },
    });
  const dropped = net.connect({ host: '127.0.0.1', port });
  dropped.on('error', () => {});
  try {
    dropped.write(
      `GET /artifacts/${artifactId} HTTP/1.1\r\nhost: daemon\r\nauthorization: Bearer daemon-secret\r\n\r\n`,
    );
    await firstWrite;

    const whole = await download();
    assert.equal(whole.status, 200);
    assert.equal(await whole.text(), HAR_TEXT);

    const again = await download();
    assert.equal(again.status, 404);
    assert.equal(((await again.json()) as { reason?: string }).reason, 'har-expired');
    assert.equal(fs.existsSync(artifactPath), false);
  } finally {
    dropped.destroy();
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
  }
});

test('daemon artifact downloads answer 404 for a consumed or unknown artifact id', async (t) => {
  if (await skipWhenLoopbackUnavailable(t)) return;

  const tempDir = mkdtempForTestSync('agent-device-artifacts-gone-');
  const artifactPath = path.join(tempDir, 'shot.png');
  fs.writeFileSync(artifactPath, 'png-body');
  const artifactId = trackTestArtifact({
    artifactPath,
    artifactType: 'screenshot',
    fileName: 'shot.png',
  });
  const server = await createDaemonHttpServer({
    token: 'daemon-secret',
    handleRequest: async (): Promise<DaemonResponse> => ({ ok: true, data: {} }),
    env: process.env,
    cwd: process.cwd(),
  });

  try {
    const port = await listenOnLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const auth = { authorization: 'Bearer daemon-secret' };

    const consumingDownload = await fetch(
      `${baseUrl}/artifacts/${encodeURIComponent(artifactId)}`,
      { headers: auth },
    );
    assert.equal(consumingDownload.status, 200);
    assert.equal(await consumingDownload.text(), 'png-body');

    for (const goneId of [artifactId, crypto.randomUUID()]) {
      const gone = await fetch(`${baseUrl}/artifacts/${encodeURIComponent(goneId)}`, {
        headers: auth,
      });
      assert.equal(gone.status, 404, `expected 404 for ${goneId}`);
      const body = (await gone.json()) as {
        ok?: boolean;
        code?: string;
        error?: string;
        reason?: string;
        hint?: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'COMMAND_FAILED');
      assert.equal(body.reason, 'RESOURCE_EXPIRED');
      assert.match(body.error ?? '', /not found or expired/);
      assert.ok(body.hint, 'the expiry hint reaches the REST caller');
    }
  } finally {
    cleanupDownloadableArtifact(artifactId);
    await closeLoopbackServer(server);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

test('downloadable artifact inventory reports a screenshot display rotation only when one was registered', async () => {
  const tempDir = mkdtempForTestSync('agent-device-artifacts-rotation-');
  const rotatedPath = path.join(tempDir, 'rotated.png');
  const plainPath = path.join(tempDir, 'plain.png');
  fs.writeFileSync(rotatedPath, 'png-body');
  fs.writeFileSync(plainPath, 'png-body');
  const rotatedId = trackTestArtifact({
    artifactPath: rotatedPath,
    artifactType: 'screenshot',
    fileName: 'rotated.png',
    displayRotation: 'landscape-right',
  });
  const plainId = trackTestArtifact({
    artifactPath: plainPath,
    artifactType: 'screenshot',
    fileName: 'plain.png',
  });

  try {
    const inventory = await listDownloadableArtifacts({}, process.env);
    const rotated = inventory.find((entry) => entry.id === rotatedId);
    const plain = inventory.find((entry) => entry.id === plainId);
    assert.equal(rotated?.displayRotation, 'landscape-right');
    assert.ok(plain);
    assert.equal(Object.hasOwn(plain, 'displayRotation'), false);
  } finally {
    cleanupDownloadableArtifact(rotatedId);
    cleanupDownloadableArtifact(plainId);
  }
});

test('retiring stale inventory preserves the file now at its path', async () => {
  const root = mkdtempForTestSync('stale-artifact-');
  const artifactPath = path.join(root, 'artifact.png');
  fs.writeFileSync(artifactPath, 'old');
  const id = trackTestArtifact({ artifactPath, artifactType: 'screenshot' });
  const next = path.join(root, 'replacement.png');
  fs.writeFileSync(next, 'replacement');
  fs.renameSync(next, artifactPath);
  try {
    expect(await listDownloadableArtifacts({}, {})).not.toContainEqual(
      expect.objectContaining({ id }),
    );
    expect(fs.readFileSync(artifactPath, 'utf8')).toBe('replacement');
  } finally {
    cleanupDownloadableArtifact(id);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
