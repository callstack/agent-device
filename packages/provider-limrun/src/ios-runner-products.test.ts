import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, test, vi } from 'vitest';
import { TIMEOUT_REASONS } from '@agent-device/kernel/errors';
import { mkdtempForTest } from '@agent-device/test-kit';
import { extractArchiveSafely } from '@agent-device/host-kit/archive';
import {
  runnerListenerEnv,
  RUNNER_XCTESTRUN_CAPTURE_OPTIONS,
} from '@agent-device/platform-apple/runner/operations';
import type { LimrunIosHost } from './ios-host.ts';
import {
  prepareLimrunRunnerProducts,
  uploadLimrunRunnerProducts,
  writeLimrunRunnerConfiguration,
} from './ios-runner-products.ts';

// The products are staged over the host's own archive and runner-listener owners.
const host = {
  kit: { extractArchiveSafely },
  apple: {
    runner: {
      listenerEnv: runnerListenerEnv,
      xctestrunCaptureOptions: RUNNER_XCTESTRUN_CAPTURE_OPTIONS,
    },
  },
} as unknown as Pick<LimrunIosHost, 'apple' | 'kit'>;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const endpoint = { port: 8100, token: 'a'.repeat(32) };

async function writeRunnerApp(directory: string): Promise<string> {
  const appPath = path.join(directory, 'AgentDeviceRunnerUITests-Runner.app');
  await fs.mkdir(path.join(appPath, 'PlugIns', 'AgentDeviceRunnerUITests.xctest'), {
    recursive: true,
  });
  await fs.writeFile(path.join(appPath, 'Runner'), 'runner executable', { mode: 0o755 });
  return appPath;
}

function stageRunnerApp(directory: string, appPath: string, signal = new AbortController().signal) {
  return prepareLimrunRunnerProducts(host, {
    directory,
    appPath,
    version: '0.1.0',
    bindAddress: '10.244.1.2',
    endpoint,
    signal,
  });
}

/** Decodes one outgoing sync request into its manifest entries and streamed payload bytes. */
async function readSync(request: RequestInit) {
  const body = gunzipSync(await new Response(request.body).arrayBuffer());
  let offset = 4 + body.readUInt32BE(0);
  const manifest = JSON.parse(body.subarray(4, offset).toString()) as {
    files: Array<{ path: string; size: number; sha256: string; mode: number }>;
    payloads: Array<{ path: string; length: number }>;
  };
  const payloads = new Map(
    manifest.payloads.map((file) => [file.path, body.subarray(offset, (offset += file.length))]),
  );
  return { files: manifest.files.sort((a, b) => a.path.localeCompare(b.path)), payloads };
}

test('app files are hashed once at staging while each launch publishes its own configuration', async () => {
  const directory = await mkdtempForTest('runner-products-');
  const appPath = await writeRunnerApp(directory);
  const testBinary = 'PlugIns/AgentDeviceRunnerUITests.xctest/AgentDeviceRunnerUITests';
  await fs.writeFile(path.join(appPath, testBinary), 'test bundle');
  const syncs: Array<Awaited<ReturnType<typeof readSync>>> = [];
  let remoteTreeMissing = false;
  vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
    syncs.push(await readSync(request));
    if (!remoteTreeMissing) return Response.json({ ok: true });
    remoteTreeMissing = false;
    return Response.json({ ok: false, needFull: ['Runner.app/Runner'] });
  });
  const readFile = vi.spyOn(fs, 'readFile');
  const products = await stageRunnerApp(directory, appPath);
  const upload = (payloadPaths?: string[]) =>
    uploadLimrunRunnerProducts(
      products,
      'https://instance.invalid',
      'token',
      new AbortController().signal,
      payloadPaths,
    );
  const launch = async (token: string) => {
    await writeLimrunRunnerConfiguration(
      host,
      products.directory,
      '10.244.1.2',
      { port: 8100, token },
      'ios',
    );
    await upload(['Runner.xctestrun']);
  };
  await upload();
  await launch('b'.repeat(32));
  remoteTreeMissing = true;
  await launch('c'.repeat(32));

  const appFiles = [`Runner.app/${testBinary}`, 'Runner.app/Runner'];
  const allFiles = [...appFiles, 'Runner.xctestrun'];
  expect(syncs.map((sync) => [...sync.payloads.keys()].sort())).toEqual([
    allFiles,
    ['Runner.xctestrun'],
    ['Runner.xctestrun'],
    allFiles,
  ]);
  for (const { files, payloads } of syncs) {
    expect(files.map((file) => file.path)).toEqual(allFiles);
    expect(files.slice(0, 2)).toEqual(syncs[0]!.files.slice(0, 2));
    expect(files[1]!.mode & 0o100).toBe(0o100);
    for (const [name, bytes] of payloads) {
      expect(files.find((file) => file.path === name)).toMatchObject({
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }
  }
  expect(
    syncs.map(
      (sync) =>
        /TOKEN<\/key><string>(\w+)</.exec(sync.payloads.get('Runner.xctestrun')!.toString())?.[1],
    ),
  ).toEqual(['a', 'b', 'c', 'c'].map((generation) => generation.repeat(32)));
  expect(syncs[3]!.payloads.get('Runner.app/Runner')?.toString()).toBe('runner executable');
  const hashedAppFiles = readFile.mock.calls
    .map(([file]) => path.relative(products.directory, String(file)))
    .filter((file) => file.startsWith('Runner.app'));
  expect(hashedAppFiles.sort()).toEqual(appFiles);
});

test('staging refuses a runner app that contains a symbolic link', async () => {
  const directory = await mkdtempForTest('runner-products-');
  const appPath = await writeRunnerApp(directory);
  await fs.symlink('Runner', path.join(appPath, 'Alias'));
  await expect(stageRunnerApp(directory, appPath)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: 'Runner products must contain regular files',
  });
});

test.each([
  {
    trigger: 'its deadline',
    abort: (deadline: AbortController) =>
      deadline.abort(new DOMException('Staging expired', 'TimeoutError')),
    error: {
      code: 'COMMAND_FAILED',
      details: { reason: TIMEOUT_REASONS.operationDeadline.reason },
    },
  },
  {
    trigger: 'a canceled request',
    abort: (_deadline: AbortController, request: AbortController) => request.abort(),
    error: { code: 'COMMAND_FAILED', details: { reason: 'request_canceled' } },
  },
])('a stalled app file read fails staging at $trigger', async ({ abort, error }) => {
  const directory = await mkdtempForTest('runner-products-');
  const appPath = await writeRunnerApp(directory);
  const deadline = new AbortController();
  const request = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const readFile = vi.spyOn(fs, 'readFile').mockReturnValue(new Promise<never>(() => {}));
  const failed = expect(stageRunnerApp(directory, appPath, request.signal)).rejects.toMatchObject(
    error,
  );
  await vi.waitFor(() => expect(readFile).toHaveBeenCalled());
  abort(deadline, request);
  await failed;
  expect(timeout).toHaveBeenCalledExactlyOnceWith(300_000);
});

test('a normal app without a test bundle reports the invalid runner path', async () => {
  const directory = await mkdtempForTest('runner-products-');
  const appPath = path.join(directory, 'Ordinary.app');
  await fs.mkdir(appPath);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(
    prepareLimrunRunnerProducts(host, {
      directory,
      appPath,
      version: '0.1.0',
      bindAddress: '10.244.1.2',
      endpoint,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: 'The app does not contain AgentDeviceRunnerUITests.xctest',
  });
  expect(fetch).not.toHaveBeenCalled();
});

test('a runner that embeds its own XCTest is refused before it reaches Limrun', async () => {
  const directory = await mkdtempForTest('runner-products-');
  const appPath = path.join(directory, 'AgentDeviceRunnerUITests-Runner.app');
  // An Xcode 26 build: the runner app carries XCTest, which crashes under the host's Xcode 27.
  await fs.mkdir(path.join(appPath, 'PlugIns', 'AgentDeviceRunnerUITests.xctest'), {
    recursive: true,
  });
  await fs.mkdir(path.join(appPath, 'Frameworks', 'XCTest.framework'), { recursive: true });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(
    prepareLimrunRunnerProducts(host, {
      directory,
      appPath,
      version: '0.1.0',
      bindAddress: '10.244.1.2',
      endpoint,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: 'The Limrun XCTest runner embeds XCTest.framework from an Xcode older than 27',
    details: { reason: 'limrun_runner_products_invalid' },
  });
  expect(fetch).not.toHaveBeenCalled();
});

test('an HTML upload failure preserves the HTTP status', async () => {
  const directory = await mkdtempForTest('runner-products-');
  await fs.writeFile(path.join(directory, 'Runner.xctestrun'), '<plist/>');
  vi.stubGlobal('fetch', async () => new Response('<html>Bad Gateway</html>', { status: 502 }));
  await expect(
    uploadLimrunRunnerProducts(
      { directory, appFiles: [] },
      'https://instance.invalid',
      'token',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED', details: { status: 502 } });
});

for (const bindAddress of ['0.0.0.0', 'localhost', '', '::1']) {
  test(`refuses ${JSON.stringify(bindAddress)} as a pod binding`, async () => {
    await expect(
      prepareLimrunRunnerProducts(host, {
        directory: await mkdtempForTest('runner-products-'),
        version: '0.1.0',
        bindAddress,
        endpoint,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  });
}

test('refuses release bytes with a mismatched checksum before extracting or deploying them', async () => {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(url);
    return new Response(
      url.endsWith('.json')
        ? JSON.stringify({
            version: '0.1.0',
            platform_target: 'iphonesimulator',
            sha256: '0'.repeat(64),
          })
        : 'untrusted archive',
    );
  });
  const directory = await mkdtempForTest('runner-products-');
  await expect(
    prepareLimrunRunnerProducts(host, {
      directory,
      version: '0.1.0',
      bindAddress: '10.244.1.2',
      endpoint,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow('iOS runner checksum mismatch');
  expect(urls).toEqual([
    'https://github.com/callstack/agent-device/releases/download/v0.1.0/agent-device-ios-runner-0.1.0.manifest.json',
    'https://github.com/callstack/agent-device/releases/download/v0.1.0/agent-device-ios-runner-0.1.0.app.tar.gz',
  ]);
  await expect(fs.stat(path.join(directory, 'extracted'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('a Watch lease rejects an iPhone manifest before downloading its runner', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      version: '0.1.0',
      platform_target: 'iphonesimulator',
      sha256: '0'.repeat(64),
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await expect(
    prepareLimrunRunnerProducts(host, {
      directory: await mkdtempForTest('watch-products-'),
      version: '0.1.0',
      platform: 'watchos',
      bindAddress: '10.0.0.1',
      endpoint,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow('Invalid watchsimulator runner release manifest');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    expect.stringContaining('/agent-device-watchos-runner-0.1.0.manifest.json'),
    expect.anything(),
  );
});

test('nightly builds require a packaged runner instead of requesting unpublished release assets', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(
    prepareLimrunRunnerProducts(host, {
      directory: await mkdtempForTest('runner-products-'),
      version: '0.1.0-nightly.20261030.123',
      bindAddress: '10.244.1.2',
      endpoint,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: 'Nightly and development builds require AGENT_DEVICE_LIMRUN_IOS_RUNNER_APP',
  });
  expect(fetch).not.toHaveBeenCalled();
});

for (const recover of [true, false]) {
  test(`a missing remote products tree ${recover ? 'recovers with full payloads' : 'fails after one full retry'}`, async () => {
    const { createServer } = await import('node:http');
    const directory = await mkdtempForTest('runner-products-');
    const products = await stageRunnerApp(directory, await writeRunnerApp(directory));
    const uploads: Array<{ payloads: Array<{ path: string; length: number }> }> = [];
    const bodies: Buffer[] = [];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = gunzipSync(Buffer.concat(chunks));
      const size = body.readUInt32BE(0);
      uploads.push(JSON.parse(body.subarray(4, 4 + size).toString()));
      bodies.push(body.subarray(4 + size));
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify(
          recover && uploads.length === 2
            ? { ok: true }
            : { ok: false, needFull: ['Runner.app/Runner'] },
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    try {
      const upload = uploadLimrunRunnerProducts(
        products,
        `http://127.0.0.1:${address.port}`,
        'token',
        new AbortController().signal,
        ['Runner.xctestrun'],
      );
      if (recover) await upload;
      else
        await expect(upload).rejects.toMatchObject({
          code: 'COMMAND_FAILED',
          details: { needFull: ['Runner.app/Runner'] },
        });
      expect(uploads).toHaveLength(2);
      expect(uploads[0]!.payloads.map((file) => file.path)).toEqual(['Runner.xctestrun']);
      expect(uploads[1]!.payloads.map((file) => file.path).sort()).toEqual([
        'Runner.app/Runner',
        'Runner.xctestrun',
      ]);
      expect(bodies[1]!.toString()).toContain('runner executable');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}

// A `/sync` reply is the instance's own JSON, and this request is authenticated with the instance
// token. Only a path this upload named is an answer about the sync; any other entry is peer text and
// stays out of the published details.
test('a sync answer naming an entry this upload did not send keeps it out of the failure', async () => {
  const { createServer } = await import('node:http');
  const token = 'liminst_deadbeefcafe';
  const directory = await mkdtempForTest('runner-products-');
  const products = await stageRunnerApp(directory, await writeRunnerApp(directory));
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: false, needFull: ['Runner.app/Runner', token] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  try {
    let failure: unknown;
    await uploadLimrunRunnerProducts(
      products,
      `http://127.0.0.1:${address.port}`,
      token,
      new AbortController().signal,
      ['Runner.xctestrun'],
    ).catch((error: unknown) => {
      failure = error;
    });

    const details = (failure as { details?: { needFull?: string[] } }).details;
    expect(details?.needFull).toEqual(['Runner.app/Runner']);
    expect(JSON.stringify(details)).not.toContain(token);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a stale needFull name still triggers the full sync retry', async () => {
  const directory = await mkdtempForTest('runner-products-');
  await fs.writeFile(path.join(directory, 'Runner.xctestrun'), '<plist/>');
  const fetch = vi
    .fn()
    .mockImplementationOnce(async () => Response.json({ ok: true, needFull: ['stale'] }))
    .mockImplementationOnce(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetch);
  await uploadLimrunRunnerProducts(
    { directory, appFiles: [] },
    'https://instance.invalid',
    'token',
    new AbortController().signal,
  );
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('invalid sync JSON returns a static failure and status', async () => {
  const directory = await mkdtempForTest('runner-products-');
  await fs.writeFile(path.join(directory, 'Runner.xctestrun'), '<plist/>');
  const token = 'syntheticInstanceCredential';
  vi.stubGlobal('fetch', async () => new Response(token));
  await expect(
    uploadLimrunRunnerProducts(
      { directory, appFiles: [] },
      'https://instance.invalid',
      token,
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'Limrun runner upload returned invalid JSON',
    details: { status: 200, reason: 'limrun_runner_upload_failed' },
    cause: undefined,
  });
});
