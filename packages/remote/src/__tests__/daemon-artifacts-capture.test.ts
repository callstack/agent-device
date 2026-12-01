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
  registered?: string;
  localPath: string;
  field?: string;
  fileName?: string;
  artifactType?: string;
  expected?: string;
  generatedName?: RegExp;
  protectedPath?: string;
};

const posixNameCases: MaterializationCase[] = [
  {
    name: 'POSIX keeps a colon in the response basename',
    command: 'snapshot',
    localPath: 'outside/shot.png',
    fileName: 'C:shot.png',
    generatedName: /^C:shot-[0-9a-f-]{36}\.png$/,
  },
  {
    name: 'POSIX keeps a colon in the generated basename',
    command: 'snapshot',
    localPath: 'outside/shot.png',
    field: 'subdir/c:path',
    fileName: '',
    generatedName: /^c:path-\d+-[0-9a-f-]{36}$/,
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
    name: 'an unregistered response name cannot replace an existing cwd file',
    command: 'snapshot',
    localPath: 'outside/x',
    fileName: '../../x',
    generatedName: /^x-[0-9a-f-]{36}$/,
    protectedPath: 'cwd/x',
  },
  {
    name: 'a long response name leaves room for the client suffix',
    command: 'snapshot',
    localPath: 'outside/long.mp4',
    fileName: `${'a'.repeat(220)}.mp4`,
    generatedName: /^a+-[0-9a-f-]{36}\.mp4$/,
  },
  {
    name: 'a long extension stays in the truncated response name',
    command: 'snapshot',
    localPath: 'outside/long',
    fileName: `a.${'b'.repeat(230)}`,
    generatedName: /^a\.b+-[0-9a-f-]{36}$/,
  },
  {
    name: 'a snapshot response cannot select directory extraction',
    command: 'snapshot',
    localPath: 'outside/archive.tar',
    fileName: 'archive.tar',
    artifactType: 'test-artifacts',
    generatedName: /^archive-[0-9a-f-]{36}\.tar$/,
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
    generatedName: /^shot-[0-9a-f-]{36}\.png$/,
  },
  {
    name: 'a record start refuses a response localPath',
    command: 'record',
    positionals: ['start'],
    localPath: 'outside/clip.mp4',
    fileName: 'clip.mp4',
    generatedName: /^clip-[0-9a-f-]{36}\.mp4$/,
  },
  {
    name: 'a perf cpu profile stop ignores the daemon echo of its start destination',
    command: 'perf',
    positionals: ['cpu', 'profile', 'stop'],
    localPath: 'client/cpu.trace',
    fileName: 'cpu.trace',
    generatedName: /^cpu-[0-9a-f-]{36}\.trace$/,
    protectedPath: 'cwd/cpu.trace',
  },
  {
    name: 'a trace stop ignores a daemon-selected client path',
    command: 'trace',
    positionals: ['stop'],
    localPath: 'cwd/private.log',
    fileName: 'trace.log',
    generatedName: /^trace-[0-9a-f-]{36}\.log$/,
    protectedPath: 'cwd/private.log',
  },
  ...(process.platform === 'win32' ? [] : posixNameCases),
])('remote artifact materialization: $name', async (c, t) => {
  if (await skipWhenLoopbackUnavailable(t, 'remote artifact download')) return;
  const root = mkdtempForTestSync('agent-device-remote-artifact-path-');
  const inRoot = (relative: string) => path.join(root, relative);
  if (c.protectedPath) {
    fs.mkdirSync(path.dirname(inRoot(c.protectedPath)), { recursive: true });
    fs.writeFileSync(inRoot(c.protectedPath), 'protected');
  }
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
              artifactType: c.artifactType ?? 'screenshot',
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
      expect(path.basename(String(saved))).toMatch(c.generatedName ?? /^path-\d+-[0-9a-f-]{36}$/);
      expect(Buffer.byteLength(path.basename(String(saved)))).toBeLessThanOrEqual(255);
    }
    expect(fs.readFileSync(String(saved), 'utf8')).toBe('artifact-bytes');
    if (c.protectedPath) expect(fs.readFileSync(inRoot(c.protectedPath), 'utf8')).toBe('protected');
    expect(fs.existsSync(inRoot('outside'))).toBe(false);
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
  {
    name: 'a Windows alternate data stream in the response basename',
    field: 'path',
    fileName: 'report.txt:trace.log',
    platform: 'win32',
  },
  {
    name: 'a Windows alternate data stream in the generated basename',
    field: 'report.txt:trace.log',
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
