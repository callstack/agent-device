import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  closeLoopbackServer,
  createTestHostEnvironment,
  listenOnLoopback,
  mkdtempForTestSync,
  skipWhenLoopbackUnavailable,
  withMockedPlatform,
} from '@agent-device/test-kit';
import { materializeRemoteArtifacts, prepareRemoteRequestArtifacts } from '../daemon-artifacts.ts';

const remote = { baseUrl: 'http://remote.example.test/agent-device', token: 'secret' };
const signal = new AbortController().signal;

test.each([
  {
    command: 'perf',
    positionals: ['memory', 'snapshot'],
    flags: { out: 'heap.hprof' },
    expected: '/client/heap.hprof',
  },
  {
    command: 'perf',
    positionals: ['cpu', 'profile', 'report', 'simpleperf', '', 'cpu.json'],
    expected: '/client/cpu.json',
  },
  {
    command: 'perf',
    positionals: ['cpu', 'profile', 'report', '', '', 'summary.json'],
    expected: '/client/summary.json',
  },
  {
    command: 'perf',
    positionals: ['trace', 'stop', '', '', 'trace.data'],
    expected: '/client/trace.data',
  },
  {
    command: 'perf',
    positionals: ['trace', 'stop', 'perfetto', '', 'trace.data'],
    expected: '/client/trace.data',
  },
  { command: 'trace', positionals: ['start', './capture.log'], expected: '/client/capture.log' },
  { command: 'trace', positionals: ['stop', 'trace.log'], expected: '/client/trace.log' },
  {
    command: 'trace',
    positionals: ['start'],
    flags: { out: 'capture.log' },
    expected: '/client/capture.log',
  },
])(
  'remote $command destinations remain client download metadata',
  async ({ command, positionals, flags, expected }) => {
    const prepared = await prepareRemoteRequestArtifacts(
      {
        command,
        session: 'capture',
        positionals,
        flags,
        meta: { cwd: '/client' },
      },
      remote,
      signal,
      createTestHostEnvironment(),
    );
    expect(prepared.clientArtifactPaths?.outPath).toBe(expected);
  },
);

test('a remote performance observation without an output does not invent a client destination', async () => {
  const prepared = await prepareRemoteRequestArtifacts(
    {
      command: 'perf',
      session: 'capture',
      positionals: ['frames'],
    },
    remote,
    signal,
    createTestHostEnvironment(),
  );
  expect(prepared.clientArtifactPaths).toBeUndefined();
});

type MaterializationCase = {
  name: string;
  command: string;
  positionals?: string[];
  flags?: { kind: string };
  registered?: string;
  localPath: string;
  field?: string;
  fileName?: string;
  expected?: string;
  generatedName?: RegExp;
};

const posixNameCases: MaterializationCase[] = [
  {
    name: 'POSIX keeps a colon in the response basename',
    command: 'snapshot',
    localPath: 'outside/shot.png',
    fileName: 'C:shot.png',
    expected: 'cwd/C:shot.png',
  },
  {
    name: 'POSIX keeps a colon in the generated basename',
    command: 'snapshot',
    localPath: 'outside/shot.png',
    field: 'subdir/c:path',
    fileName: '',
    generatedName: /^c:path-\d+$/,
  },
];

test.for<MaterializationCase>([
  {
    name: 'a registered destination wins over a response localPath and invalid name',
    command: 'screenshot',
    registered: 'client/shot.png',
    localPath: 'outside/shot.png',
    fileName: 'shot\0.png',
    expected: 'client/shot.png',
  },
  {
    name: 'an unregistered response localPath and file name stay in cwd',
    command: 'snapshot',
    localPath: 'outside/x',
    fileName: '../../x',
    expected: 'cwd/x',
  },
  {
    name: 'an omitted file name generates a destination in cwd',
    command: 'snapshot',
    localPath: 'outside/shot.png',
  },
  {
    name: 'a close does not authorize an unrelated response artifact destination',
    command: 'close',
    localPath: 'outside/shot.png',
    fileName: 'shot.png',
    expected: 'cwd/shot.png',
  },
  {
    name: 'a record start refuses a response localPath',
    command: 'record',
    positionals: ['start'],
    localPath: 'outside/clip.mp4',
    fileName: 'clip.mp4',
    expected: 'cwd/clip.mp4',
  },
  {
    name: 'a perf cpu profile stop refuses a hostile response localPath',
    command: 'perf',
    positionals: ['cpu', 'profile', 'stop'],
    field: 'outPath',
    localPath: '../../etc/x',
    fileName: 'cpu.trace',
    generatedName: /^perf-[0-9a-f-]{36}$/,
  },
  {
    name: 'a trace stop refuses an absolute response localPath',
    command: 'trace',
    positionals: ['stop'],
    field: 'outPath',
    localPath: '/etc/x',
    fileName: '../../x',
    generatedName: /^trace-[0-9a-f-]{36}\.log$/,
  },
  {
    name: 'a perf cpu profile report keeps a json suffix, not the daemon-supplied name',
    command: 'perf',
    positionals: ['cpu', 'profile', 'report', 'xctrace'],
    field: 'outPath',
    localPath: '/etc/x',
    fileName: 'report.sh',
    generatedName: /^perf-[0-9a-f-]{36}\.json$/,
  },
  {
    name: 'an xctrace capture stop keeps an archive suffix',
    command: 'perf',
    positionals: ['trace', 'stop', 'xctrace'],
    field: 'outPath',
    localPath: '/etc/x',
    fileName: 'capture.exe',
    generatedName: /^perf-[0-9a-f-]{36}\.tar\.gz$/,
  },
  {
    name: 'a perf memory snapshot keeps the suffix of its kind',
    command: 'perf',
    positionals: ['memory', 'snapshot'],
    flags: { kind: 'android-hprof' },
    field: 'outPath',
    localPath: '/etc/x',
    fileName: 'heap.sh',
    generatedName: /^perf-[0-9a-f-]{36}\.hprof$/,
  },
  {
    name: 'a Limrun iOS memory report keeps a text suffix',
    command: 'perf',
    positionals: ['memory', 'snapshot'],
    flags: { kind: 'memory-report' },
    field: 'outPath',
    localPath: '/etc/x',
    fileName: 'report.sh',
    generatedName: /^perf-[0-9a-f-]{36}\.txt$/,
  },
  {
    name: 'a perfetto trace stop keeps the suffix of its kind',
    command: 'perf',
    positionals: ['trace', 'stop'],
    flags: { kind: 'perfetto' },
    field: 'outPath',
    localPath: '/etc/x',
    fileName: 'x.sh',
    generatedName: /^perf-[0-9a-f-]{36}\.perfetto-trace$/,
  },
  {
    name: 'a trace stop with its own --out writes there',
    command: 'trace',
    positionals: ['stop', 'client/t.trace'],
    field: 'outPath',
    registered: 'client/t.trace',
    localPath: '/etc/x',
    expected: 'client/t.trace',
  },
  ...(process.platform === 'win32' ? [] : posixNameCases),
])('remote artifact materialization: $name', async (c, t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote artifact download')) return;
  const root = mkdtempForTestSync('agent-device-remote-artifact-path-');
  const inRoot = (relative: string) => path.join(root, relative);
  const field = c.field ?? 'path';
  const server = http.createServer((_req, res) => res.end('artifact-bytes'));
  try {
    const port = await listenOnLoopback(server);
    const response = await materializeRemoteArtifacts(
      { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' },
      {
        token: 'secret',
        command: c.command,
        session: 'capture',
        positionals: c.positionals ?? ['stop'],
        ...(c.flags ? { flags: c.flags } : {}),
        meta: {
          cwd: inRoot('cwd'),
          ...(c.registered ? { clientArtifactPaths: { [field]: inRoot(c.registered) } } : {}),
        },
      },
      {
        ok: true,
        data: {
          artifacts: [
            {
              artifactId: 'a1',
              field,
              artifactType: 'screenshot',
              path: '/daemon/x',
              localPath: inRoot(c.localPath),
              ...(c.fileName === undefined ? {} : { fileName: c.fileName }),
            },
          ],
        },
      },
      createTestHostEnvironment(),
      inRoot('state'),
    );
    const saved = response.ok && response.data?.[field];
    expect(saved).toEqual(c.expected ? inRoot(c.expected) : expect.any(String));
    if (!c.expected) {
      expect(path.dirname(String(saved))).toBe(inRoot('cwd'));
      expect(path.basename(String(saved))).toMatch(c.generatedName ?? /^path-\d+$/);
    }
    expect(fs.readFileSync(String(saved), 'utf8')).toBe('artifact-bytes');
    expect(fs.existsSync(inRoot('outside'))).toBe(false);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('a directory-shaped trace response is refused and keeps the existing output file', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote artifact download')) return;
  const root = mkdtempForTestSync('agent-device-remote-artifact-capture-dir-');
  const outPath = path.join(root, 't.trace');
  fs.writeFileSync(outPath, 'previous-bytes');
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    res.writeHead(500).end();
  });
  try {
    const port = await listenOnLoopback(server);
    await expect(
      materializeRemoteArtifacts(
        { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' },
        {
          token: 'secret',
          command: 'trace',
          session: 'capture',
          positionals: ['stop', outPath],
          meta: { cwd: root, clientArtifactPaths: { outPath } },
        },
        {
          ok: true,
          data: {
            artifacts: [
              {
                artifactId: 'a1',
                field: 'outPath',
                artifactType: 'test-artifacts',
                path: '/daemon/x',
              },
            ],
          },
        },
        createTestHostEnvironment(),
        path.join(root, 'state'),
      ),
    ).rejects.toMatchObject({ details: { reason: 'remote_capture_output_directory_shaped' } });
    expect(requests).toBe(0);
    expect(fs.readFileSync(outPath, 'utf8')).toBe('previous-bytes');
  } finally {
    await closeLoopbackServer(server);
  }
});

type InvalidNameCase = {
  name: string;
  field: string;
  fileName: string | null;
  platform?: NodeJS.Platform;
};

test.for<InvalidNameCase>([
  { name: 'a NUL byte', field: 'path', fileName: 'shot\0.png' },
  { name: 'a NUL byte in the directory part', field: 'path', fileName: 'bad\0/shot.png' },
  { name: 'explicit null', field: 'path', fileName: null },
  {
    name: 'a Windows drive prefix on the response basename',
    field: 'path',
    fileName: 'subdir/C:shot.png',
    platform: 'win32',
  },
  {
    name: 'a Windows drive prefix on the generated basename',
    field: 'subdir/c:path',
    fileName: '',
    platform: 'win32',
  },
])('a remote artifact with $name is dropped and the action result is kept', async (c, t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote artifact download')) return;
  const root = mkdtempForTestSync('agent-device-remote-artifact-invalid-name-');
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(cwd);
  const requested: string[] = [];
  const server = http.createServer((req, res) => {
    requested.push(req.url ?? '');
    res.writeHead(404).end();
  });
  try {
    const port = await listenOnLoopback(server);
    const response = await withMockedPlatform(c.platform ?? process.platform, () =>
      materializeRemoteArtifacts(
        { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' },
        {
          token: 'secret',
          command: 'snapshot',
          session: 'capture',
          positionals: [],
          meta: { cwd },
        },
        {
          ok: true,
          data: {
            nodes: 3,
            path: '/daemon/x',
            artifacts: [
              {
                artifactId: 'invalid',
                field: c.field,
                artifactType: 'screenshot',
                path: '/daemon/x',
                fileName: c.fileName as string,
              },
            ],
          },
        },
        createTestHostEnvironment(),
        path.join(root, 'state'),
      ),
    );
    expect(response).toEqual({
      ok: true,
      data: {
        nodes: 3,
        path: '/daemon/x',
        artifacts: [],
        droppedArtifacts: [{ field: c.field, reason: 'artifact_name_invalid' }],
        warnings: [
          `The remote artifact for "${c.field}" was not downloaded: its name cannot be a file name.`,
        ],
      },
    });
    expect(requested).toEqual([]);
    expect(fs.readdirSync(cwd)).toEqual([]);
  } finally {
    await closeLoopbackServer(server);
  }
});

type FailedTransfer = { name: string; serve: (res: http.ServerResponse) => void };

test.for<FailedTransfer>([
  {
    name: 'the transfer is refused',
    serve: (res: http.ServerResponse) => res.writeHead(500).end(),
  },
  {
    name: 'the transfer drops mid-body',
    serve: (res: http.ServerResponse) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '64' });
      res.write('partial');
      res.destroy();
    },
  },
])('a perf memory snapshot keeps an existing --out file when $name', async ({ serve }, t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote artifact download')) return;
  const root = mkdtempForTestSync('agent-device-remote-memory-report-');
  const outPath = path.join(root, 'previous.txt');
  fs.writeFileSync(outPath, 'previous report');
  const server = http.createServer((_req, res) => serve(res));
  try {
    const port = await listenOnLoopback(server);
    const outcome = await materializeRemoteArtifacts(
      { baseUrl: `http://127.0.0.1:${port}`, token: 'secret' },
      {
        token: 'secret',
        command: 'perf',
        session: 'capture',
        positionals: ['memory', 'snapshot'],
        flags: { kind: 'memory-report' },
        meta: { cwd: root, clientArtifactPaths: { outPath } },
      },
      {
        ok: true,
        data: {
          artifacts: [
            { artifactId: 'a1', field: 'outPath', artifactType: 'perf', path: '/daemon/r.txt' },
          ],
        },
      },
      createTestHostEnvironment(),
      path.join(root, 'state'),
    ).catch((error: unknown) => error);

    expect(outcome).not.toMatchObject({ ok: true, data: { outPath } });
    expect(fs.readFileSync(outPath, 'utf8')).toBe('previous report');
    expect(fs.readdirSync(root).filter((name) => name !== 'state')).toEqual(['previous.txt']);
  } finally {
    await closeLoopbackServer(server);
  }
});
