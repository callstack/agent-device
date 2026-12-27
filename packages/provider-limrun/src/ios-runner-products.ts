import { awaitWithSignal } from '@agent-device/kernel/await-with-signal';
import { limrunRunnerError } from './ios-runner-errors.ts';
import type { LimrunIosHost } from './ios-host.ts';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { escapeXmlTextAndAttribute } from '@agent-device/xml';
import { downloadLimrunFile } from './download-file.ts';

type RunnerProductFile = Readonly<{ path: string; size: number; sha256: string; mode: number }>;

/** A private staged tree. Its app files never change; only the configuration is rewritten. */
export type LimrunRunnerProducts = Readonly<{
  directory: string;
  appFiles: readonly RunnerProductFile[];
}>;

export const CONFIGURATION_FILE = 'Runner.xctestrun';

/** Stages the version-matched release runner, or an explicitly supplied development build. */
export async function prepareLimrunRunnerProducts(
  host: Pick<LimrunIosHost, 'apple' | 'kit'>,
  input: {
    directory: string;
    version: string;
    platform?: 'ios' | 'watchos';
    appPath?: string;
    bindAddress: string;
    endpoint: { port: number; token: string };
    signal: AbortSignal;
  },
): Promise<LimrunRunnerProducts> {
  if (isIP(input.bindAddress) !== 4 || input.bindAddress === '0.0.0.0') {
    throw limrunRunnerError('productsInvalid', 'Limrun USE_IP must be a concrete IPv4 address');
  }
  const products = path.join(input.directory, `runner-${randomUUID()}`);
  await fs.mkdir(products);
  const platform = input.platform ?? 'ios';
  const appPath = input.appPath || (await downloadReleaseRunner(host, input, platform));
  input.signal.throwIfAborted();
  if (
    !appPath.endsWith('.app') ||
    !(
      await fs.stat(appPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
      })
    )?.isDirectory()
  ) {
    throw limrunRunnerError(
      'productsInvalid',
      'The Limrun XCTest runner must be a simulator .app',
      {},
      'INVALID_ARGS',
    );
  }
  const plugins = await fs
    .readdir(path.join(appPath, 'PlugIns'))
    .catch((error: unknown): string[] => {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
      throw error;
    });
  if (!plugins.includes('AgentDeviceRunnerUITests.xctest')) {
    throw limrunRunnerError(
      'productsInvalid',
      'The app does not contain AgentDeviceRunnerUITests.xctest',
      {},
      'INVALID_ARGS',
    );
  }
  // Limrun hosts drive XCTest with Xcode 27, which loads XCTest from its own platform directory
  // (see TestingEnvironmentVariables below). A runner that embeds XCTest.framework was built with
  // an older Xcode, and its test host crashes at startup there.
  const embeddedXctest = await fs
    .stat(path.join(appPath, 'Frameworks', 'XCTest.framework'))
    .catch(() => null);
  if (embeddedXctest?.isDirectory()) {
    throw limrunRunnerError(
      'productsInvalid',
      'The Limrun XCTest runner embeds XCTest.framework from an Xcode older than 27',
      {
        hint: 'Build and package the simulator runner with Xcode 27, for example with DEVELOPER_DIR set to an Xcode 27 install.',
      },
      'INVALID_ARGS',
    );
  }
  await fs.cp(appPath, path.join(products, 'Runner.app'), { recursive: true });
  const hashing = AbortSignal.any([input.signal, AbortSignal.timeout(300_000)]);
  // Listed before the configuration exists, so every entry is an app file.
  // A stalled read does not observe the signal, so the wait is bounded here as well.
  const appFiles = await awaitWithSignal(listRunnerProductFiles(products, hashing), hashing);
  await writeLimrunRunnerConfiguration(host, products, input.bindAddress, input.endpoint, platform);
  return { directory: products, appFiles };
}

async function listRunnerProductFiles(
  directory: string,
  signal: AbortSignal,
  relative = '',
): Promise<RunnerProductFile[]> {
  const files: RunnerProductFile[] = [];
  for (const entry of await fs.readdir(path.join(directory, relative), { withFileTypes: true })) {
    signal.throwIfAborted();
    const name = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listRunnerProductFiles(directory, signal, name)));
      continue;
    }
    if (!entry.isFile())
      throw limrunRunnerError(
        'productsInvalid',
        'Runner products must contain regular files',
        {},
        'INVALID_ARGS',
      );
    files.push(await describeRunnerProductFile(directory, name, signal));
  }
  return files;
}

async function describeRunnerProductFile(
  directory: string,
  name: string,
  signal: AbortSignal,
): Promise<RunnerProductFile> {
  const file = path.join(directory, name);
  const stat = await fs.stat(file);
  const sha256 = createHash('sha256')
    .update(await fs.readFile(file, { signal }))
    .digest('hex');
  return { path: name, size: stat.size, mode: stat.mode & 0o777, sha256 };
}

async function downloadReleaseRunner(
  host: Pick<LimrunIosHost, 'kit'>,
  input: { directory: string; version: string; signal: AbortSignal },
  platform: 'ios' | 'watchos',
): Promise<string> {
  const sdk = platform === 'watchos' ? 'watchsimulator' : 'iphonesimulator';
  if (!/^\d+\.\d+\.\d+$/.test(input.version)) {
    throw limrunRunnerError(
      'productsInvalid',
      `Nightly and development builds require AGENT_DEVICE_LIMRUN_${platform.toUpperCase()}_RUNNER_APP`,
      {
        hint: 'Point it at the simulator runner .app built from this agent-device checkout.',
      },
      'INVALID_ARGS',
    );
  }
  const name = `agent-device-${platform}-runner-${input.version}`;
  const release = `https://github.com/callstack/agent-device/releases/download/v${input.version}`;
  const manifestPath = path.join(input.directory, 'manifest.json');
  const { PROVIDER_METADATA_BODY_LIMIT_BYTES } =
    await import('@agent-device/host-kit/response-body');
  await downloadLimrunFile({
    url: `${release}/${name}.manifest.json`,
    destinationPath: manifestPath,
    timeoutMs: 120_000,
    maxBytes: PROVIDER_METADATA_BODY_LIMIT_BYTES,
    signal: input.signal,
  });
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  if (
    manifest.version !== input.version ||
    manifest.platform_target !== sdk ||
    typeof manifest.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256)
  ) {
    throw limrunRunnerError('productsInvalid', `Invalid ${sdk} runner release manifest`);
  }
  const archivePath = path.join(input.directory, 'runner.tar.gz');
  await downloadLimrunFile({
    url: `${release}/${name}.app.tar.gz`,
    destinationPath: archivePath,
    timeoutMs: 120_000,
    signal: input.signal,
  });
  input.signal.throwIfAborted();
  const digest = createHash('sha256')
    .update(await fs.readFile(archivePath, { signal: input.signal }))
    .digest('hex');
  if (digest !== manifest.sha256)
    throw limrunRunnerError(
      'productsInvalid',
      `${platform === 'ios' ? 'iOS' : 'watchOS'} runner checksum mismatch`,
    );
  const extracted = path.join(input.directory, 'extracted');
  await host.kit.extractArchiveSafely({
    archivePath,
    outputRoot: extracted,
    type: 'tgz',
    signal: input.signal,
  });
  return path.join(extracted, `${name}.app`);
}

export async function writeLimrunRunnerConfiguration(
  host: Pick<LimrunIosHost, 'apple'>,
  directory: string,
  bindAddress: string,
  endpoint: { port: number; token: string },
  platform: 'ios' | 'watchos',
): Promise<void> {
  const string = (value: string) => `<string>${escapeXmlTextAndAttribute(value)}</string>`;
  const platformDirectory =
    platform === 'watchos' ? 'WatchSimulator.platform' : 'iPhoneSimulator.platform';
  const environment = host.apple.runner.listenerEnv(endpoint, bindAddress);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>AgentDeviceRunnerUITests</key><dict>
<key>BlueprintName</key><string>AgentDeviceRunnerUITests</string>
<key>ProductModuleName</key><string>AgentDeviceRunnerUITests</string>
<key>TestHostPath</key><string>__TESTROOT__/Runner.app</string>
<key>TestBundlePath</key><string>__TESTHOST__/PlugIns/AgentDeviceRunnerUITests.xctest</string>
<key>IsUITestBundle</key><true/>
<key>UITargetAppPath</key><string>__TESTROOT__/Runner.app</string>
${Object.entries(host.apple.runner.xctestrunCaptureOptions)
  .map(([key, value]) => `<key>${key}</key>${string(value)}`)
  .join('')}
<key>OnlyTestIdentifiers</key><array><string>RunnerTests/testCommand</string></array>
<key>TestingEnvironmentVariables</key><dict>
<key>DYLD_FRAMEWORK_PATH</key><string>__PLATFORMS__/${platformDirectory}/Developer/Library/Frameworks</string>
<key>DYLD_LIBRARY_PATH</key><string>__PLATFORMS__/${platformDirectory}/Developer/usr/lib</string>
</dict>
<key>EnvironmentVariables</key><dict>${Object.entries(environment)
    .map(([key, value]) => `<key>${key}</key>${string(value)}`)
    .join('')}</dict>
</dict><key>__xctestrun_metadata__</key><dict><key>FormatVersion</key><integer>1</integer></dict></dict></plist>`;
  await fs.writeFile(path.join(directory, CONFIGURATION_FILE), xml, { mode: 0o600 });
}

/** The SDK syncFolder cannot accept cancellation and may load the omitted xdelta WASM even with gzip. */
export async function uploadLimrunRunnerProducts(
  products: LimrunRunnerProducts,
  apiUrl: string,
  token: string,
  signal: AbortSignal,
  payloadPaths?: readonly string[],
): Promise<void> {
  const { directory } = products;
  signal.throwIfAborted();
  const files = [
    ...products.appFiles,
    await describeRunnerProductFile(directory, CONFIGURATION_FILE, signal),
  ];
  const selected = payloadPaths ? files.filter((file) => payloadPaths.includes(file.path)) : files;
  // Only a path this upload named is a sync answer: an entry the instance returns is its own text and
  // can echo the token this request is authenticated with. So a failure names back only what it was
  // asked to sync, and drops anything else it put in that field.
  const knownProductPaths = new Set(files.map((file) => file.path));
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const result = await upload(attempt === 0 ? selected : files);
    const needFull = result.needFull ?? [];
    if (result.ok === true && needFull.length === 0) return;
    if (needFull.length === 0 || attempt === 1) {
      throw limrunRunnerError('uploadFailed', 'Limrun runner products could not be synchronized', {
        needFull: needFull.filter((name) => knownProductPaths.has(name)),
      });
    }
  }

  async function upload(payloads: typeof files): Promise<{ ok?: boolean; needFull?: string[] }> {
    const metadata = Buffer.from(
      JSON.stringify({
        id: randomUUID(),
        rootName: path.basename(directory),
        install: false,
        files,
        payloads: payloads.map((file) => ({
          kind: 'full',
          path: file.path,
          targetSha256: file.sha256,
          length: file.size,
        })),
      }),
    );
    const size = Buffer.alloc(4);
    size.writeUInt32BE(metadata.length);
    async function* body() {
      yield size;
      yield metadata;
      for (const file of payloads)
        yield* createReadStream(path.join(directory, file.path), { signal });
    }
    const stream = createGzip();
    const compression = pipeline(Readable.from(body()), stream, { signal }).catch(() => {});
    try {
      const response = await fetch(`${apiUrl}/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'gzip',
        },
        body: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
        duplex: 'half',
        signal,
        redirect: 'error',
      } as RequestInit & { duplex: 'half' });
      if (!response.ok) {
        await response.body?.cancel();
        throw limrunRunnerError(
          'uploadFailed',
          `Limrun runner upload failed (${response.status})`,
          {
            status: response.status,
          },
        );
      }
      const { readBoundedResponseText } = await import('@agent-device/host-kit/response-body');
      const text = await readBoundedResponseText(response);
      try {
        return JSON.parse(text) as { ok?: boolean; needFull?: string[] };
      } catch {
        signal.throwIfAborted();
        throw limrunRunnerError('uploadFailed', 'Limrun runner upload returned invalid JSON', {
          status: response.status,
        });
      }
    } finally {
      stream.destroy();
      await compression;
    }
  }
}
