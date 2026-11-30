import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { DaemonArtifact } from '@agent-device/kernel/contracts';
import { expect, test, type TestContext } from 'vitest';
import {
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { materializeRemoteArtifacts } from '../daemon-artifacts.ts';

async function withRecordingServer(
  t: TestContext,
  run: (
    cwd: string,
    stop: ReturnType<typeof recordStop>,
    artifactRequests: string[],
  ) => Promise<void>,
): Promise<void> {
  if (await skipWhenLoopbackUnavailable(t, 'remote recording download')) return;
  const root = mkdtempForTestSync('agent-device-record-download-');
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(cwd);
  const artifactRequests: string[] = [];
  // Each artifact's bytes are its own id, served as binary so the body is never read as HTML.
  const server = http.createServer((req, res) => {
    artifactRequests.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(path.basename(req.url ?? ''));
  });
  try {
    const port = await listenOnLoopback(server);
    await run(
      cwd,
      recordStop(`http://127.0.0.1:${port}`, cwd, path.join(root, 'state')),
      artifactRequests,
    );
  } finally {
    await closeLoopbackServer(server);
  }
}

function recordStop(baseUrl: string, cwd: string, stateDir: string) {
  return async (artifacts: DaemonArtifact[], requested?: string, chunks?: unknown) => {
    const response = await materializeRemoteArtifacts(
      { baseUrl, token: 'secret' },
      {
        token: 'secret',
        command: 'record',
        session: 'capture',
        positionals: requested ? ['stop', requested] : ['stop'],
        meta: { cwd },
      },
      { ok: true, data: { artifacts, chunks, outPath: '/daemon/other.mp4' } },
      createTestHostEnvironment(),
      stateDir,
    );
    if (!response.ok) throw new Error(response.error.message);
    return response.data;
  };
}

const video = {
  artifactId: 'video',
  field: 'outPath',
  artifactType: 'screen-recording',
  path: '/daemon/clip.mp4',
  fileName: 'clip.mp4',
} satisfies DaemonArtifact;

test('record stop ignores the daemon localPath and warns about the cwd download', async (t) => {
  await withRecordingServer(t, async (cwd, stop) => {
    const hostile = path.resolve(cwd, '../hostile.mp4');
    const data = await stop([{ ...video, localPath: hostile }]);
    const fallback = String(data?.outPath);
    expect(path.dirname(fallback)).toBe(cwd);
    expect(path.basename(fallback)).toMatch(/^clip-[0-9a-f-]{36}\.mp4$/);
    expect(fs.existsSync(hostile)).toBe(false);
    expect(fs.readFileSync(fallback, 'utf8')).toBe('video');
    expect(data).toMatchObject({
      outPath: fallback,
      recordingDestinationWarnings: [
        { reason: 'recording_destination_not_requested', field: 'outPath', path: fallback },
      ],
      warnings: [expect.stringContaining(fallback)],
    });
  });
});

test('record stop uses the destination named in the current request', async (t) => {
  await withRecordingServer(t, async (cwd, stop) => {
    const hostile = path.resolve(cwd, '../hostile.mp4');
    const data = await stop(
      [{ ...video, localPath: hostile, fileName: 'clip\0.mp4' }],
      '../requested.mp4',
    );
    const requested = path.resolve(cwd, '../requested.mp4');
    expect(fs.existsSync(hostile)).toBe(false);
    expect(fs.readFileSync(requested, 'utf8')).toBe('video');
    expect(data?.outPath).toBe(requested);
    expect(data?.recordingDestinationWarnings).toBeUndefined();
  });
});

test('unnamed record stop leaves an existing destination symlink untouched', async (t) => {
  await withRecordingServer(t, async (cwd, stop) => {
    const destination = path.join(cwd, 'clip.mp4');
    const target = path.resolve(cwd, '../target');
    fs.writeFileSync(target, 'original');
    fs.symlinkSync(target, destination);
    const data = await stop([video]);
    const saved = String(data?.outPath);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(path.basename(saved)).toMatch(/^clip-[0-9a-f-]{36}\.mp4$/);
    expect(fs.readFileSync(saved, 'utf8')).toBe('video');
    expect(fs.readdirSync(cwd)).toHaveLength(2);
  });
});

test.for([
  'C:foo.mp4',
  'clip.mp4:stream',
  '..',
  'CON.mp4',
  'nested/clip.mp4',
  String.raw`x\clip.mp4`,
  'x\n.mp4',
  `${'a'.repeat(250)}.mp4`,
])('record stop generates a name in cwd for %j', async (fileName, t) => {
  await withRecordingServer(t, async (cwd, stop) => {
    const data = await stop([{ ...video, fileName }]);
    const names = fs.readdirSync(cwd);
    expect(names).toHaveLength(1);
    expect(names).not.toContain(fileName);
    expect(names).not.toContain(path.posix.basename(fileName));
    expect(names).not.toContain(path.win32.basename(fileName));
    const destination = path.join(cwd, names[0]!);
    expect(data?.outPath).toBe(destination);
    expect(fs.readFileSync(destination, 'utf8')).toBe('video');
    expect(data?.recordingDestinationWarnings).toEqual([
      { reason: 'recording_destination_not_requested', field: 'outPath', path: destination },
    ]);
  });
});

test.for([
  { field: 'outPath', artifactType: 'screen-recording' },
  { field: 'chunkPath', artifactType: 'screen-recording-chunk' },
  { field: 'telemetryPath', artifactType: 'screen-recording-telemetry' },
])('unnamed record stop drops a NUL in the $field artifact name', async (artifact, t) => {
  await withRecordingServer(t, async (cwd, stop, artifactRequests) => {
    const { field } = artifact;
    const data = await stop([{ ...video, ...artifact, fileName: 'clip\0.mp4' }]);
    expect(data).toMatchObject({
      outPath: '/daemon/other.mp4',
      artifacts: [],
      droppedArtifacts: [{ field, reason: 'artifact_name_invalid' }],
      warnings: [
        `The remote artifact for "${field}" was not downloaded: its name cannot be a file name.`,
      ],
    });
    expect(data?.recordingDestinationWarnings).toBeUndefined();
    expect(artifactRequests).toEqual([]);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
});

test('record stop downloads each chunk and telemetry to cwd', async (t) => {
  await withRecordingServer(t, async (cwd, stop) => {
    const data = await stop(
      [
        video,
        {
          artifactId: 'chunk',
          field: 'chunkPath',
          artifactType: 'screen-recording-chunk',
          fileName: 'second.mp4',
          localPath: path.resolve(cwd, '../second.mp4'),
        },
        {
          artifactId: 'telemetry',
          field: 'telemetryPath',
          artifactType: 'screen-recording-telemetry',
          fileName: 'telemetry.json',
          localPath: path.resolve(cwd, '../telemetry.json'),
        },
      ],
      undefined,
      [
        { index: 0, path: video.path },
        { index: 1, path: '/daemon/second.mp4' },
      ],
    );
    const first = String(data?.outPath);
    const second = String((data?.chunks as Array<{ path: string }> | undefined)?.[1]?.path);
    const telemetry = String(data?.telemetryPath);
    expect(path.basename(first)).toMatch(/^clip-[0-9a-f-]{36}\.mp4$/);
    expect(path.basename(second)).toMatch(/^second-[0-9a-f-]{36}\.mp4$/);
    expect(path.basename(telemetry)).toMatch(/^telemetry-[0-9a-f-]{36}\.json$/);
    expect(fs.readFileSync(first, 'utf8')).toBe('video');
    expect(fs.readFileSync(second, 'utf8')).toBe('chunk');
    expect(fs.readFileSync(telemetry, 'utf8')).toBe('telemetry');
    expect(fs.existsSync(path.resolve(cwd, '../second.mp4'))).toBe(false);
    expect(fs.existsSync(path.resolve(cwd, '../telemetry.json'))).toBe(false);
    expect(data).toMatchObject({
      chunks: [
        { index: 0, path: first },
        { index: 1, path: second },
      ],
      telemetryPath: telemetry,
      recordingDestinationWarnings: [
        { field: 'outPath', path: first },
        { field: 'chunkPath', path: second },
        { field: 'telemetryPath', path: telemetry },
      ],
    });
  });
});
