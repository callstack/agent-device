import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import { createSnapshotSourceDeadline } from './deadline.ts';
import { PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, readPackagedSnapshotBridge } from './prebuilt.ts';
import type { SnapshotSourceHost } from './types.ts';
import { writePackagedBridgeFixture } from './prebuilt.fixtures.ts';

const host: Pick<SnapshotSourceHost, 'exists' | 'stat' | 'access' | 'readText' | 'readBinary'> = {
  exists: existsSync,
  access: (filePath) => access(filePath, constants.X_OK),
  readBinary: readFile,
  readText: (filePath: string, options?: { signal?: AbortSignal }) =>
    readFile(filePath, { ...options, encoding: 'utf8' }),
  stat,
};

async function setup() {
  const projectRoot = await mkdtempForTest('prebuilt-bridge-');
  return {
    ...(await writePackagedBridgeFixture(projectRoot)),
    resolve: (overrides: Partial<typeof host> = {}, signal?: AbortSignal, now = Date.now) =>
      readPackagedSnapshotBridge({
        host: { ...host, ...overrides },
        projectRoot,
        deadline: createSnapshotSourceDeadline(PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS, signal, now),
      }),
  };
}

test('the verified binary digest is the identity even when sources are identical', async () => {
  const { manifest, binaryPath, manifestPath, resolve } = await setup();
  await expect(resolve()).resolves.toMatchObject({
    path: binaryPath,
    binarySha256: manifest.binarySha256,
  });

  const otherBytes = 'built and signed with another toolchain';
  const binarySha256 = createHash('sha256').update(otherBytes).digest('hex');
  await writeFile(binaryPath, otherBytes);
  await writeFile(manifestPath, JSON.stringify({ ...manifest, binarySha256 }));
  await expect(resolve()).resolves.toMatchObject({ path: binaryPath, binarySha256 });
});

test.each([
  { architectures: ['arm64', 'arm64'] },
  { architectures: ['arm64'] },
  { architectures: ['arm64', 'x86_64', 'powerpc'] },
  { sourceHash: 'invalid' },
  { binarySha256: 'invalid' },
  { protocolVersion: '1' },
  { sourceVersion: null },
  { build: { xcode: 'Xcode 26.2' } },
])('refuses a malformed manifest with %j', async (override) => {
  const { manifest, manifestPath, resolve } = await setup();
  await writeFile(manifestPath, JSON.stringify({ ...manifest, ...override }));
  await expect(resolve()).rejects.toMatchObject({
    failureCode: 'packaged-bridge-manifest-invalid',
  });
});

test.each(['{ malformed', 'null'])('refuses manifest contents %s', async (contents) => {
  const { manifestPath, resolve } = await setup();
  await writeFile(manifestPath, contents);
  await expect(resolve()).rejects.toMatchObject({
    failureCode: 'packaged-bridge-manifest-invalid',
  });
});

test.each([{ protocolVersion: 999 }, { sourceVersion: 'outdated' }])(
  'refuses a stale bridge with %j',
  async (override) => {
    const { manifest, manifestPath, resolve } = await setup();
    await writeFile(manifestPath, JSON.stringify({ ...manifest, ...override }));
    await expect(resolve()).rejects.toMatchObject({
      failureCode: 'packaged-bridge-identity-mismatch',
    });
  },
);

test('a missing bundled source identifies the incomplete package member', async () => {
  const { sources, resolve } = await setup();
  const filePath = path.join(sources, 'ForegroundApplicationGeometry.h');
  await rm(filePath);
  await expect(resolve()).rejects.toMatchObject({
    failureKind: 'unsupported',
    failureCode: 'packaged-bridge-incomplete',
    details: { filePath },
  });
});

test('a change to a shared reader header invalidates the packaged bridge', async () => {
  const { sources, resolve } = await setup();
  await writeFile(path.join(sources, 'ForegroundApplicationGeometry.h'), 'edited header');
  await expect(resolve()).rejects.toMatchObject({
    failureCode: 'packaged-bridge-identity-mismatch',
  });
});

test('refuses changed binary bytes and a binary without execute permissions', async () => {
  const { binaryPath, resolve } = await setup();
  await writeFile(binaryPath, 'corrupted');
  await expect(resolve()).rejects.toMatchObject({
    failureCode: 'packaged-bridge-checksum-mismatch',
  });
  await chmod(binaryPath, 0o644);
  await expect(resolve()).rejects.toMatchObject({ failureCode: 'packaged-bridge-not-executable' });
});

test('reports a typed refusal when the launching user lacks execute access', async () => {
  const { resolve } = await setup();
  await expect(
    resolve({
      access: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    }),
  ).rejects.toMatchObject({ failureCode: 'packaged-bridge-not-executable' });
});

test('distinguishes an incomplete package, an invalid file, and an absent bridge', async () => {
  const { binaryPath, manifestPath, resolve } = await setup();
  await rm(binaryPath);
  await expect(resolve()).rejects.toMatchObject({ failureCode: 'packaged-bridge-incomplete' });
  await mkdir(binaryPath);
  await expect(resolve()).rejects.toMatchObject({ failureCode: 'packaged-bridge-file-invalid' });
  await rm(binaryPath, { recursive: true });
  await rm(manifestPath);
  await expect(resolve()).rejects.toMatchObject({ failureCode: 'packaged-bridge-missing' });
});

test('reports the packaged bridge deadline when source fingerprinting runs out of time', async () => {
  const { sources, resolve } = await setup();
  let now = 0;
  const readBinary = async (filePath: string) => {
    expect(path.dirname(filePath)).toBe(sources);
    const bytes = await readFile(filePath);
    now = PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS;
    return bytes;
  };
  await expect(resolve({ readBinary }, undefined, () => now)).rejects.toMatchObject({
    failureKind: 'timeout',
    failureCode: 'packaged-bridge-deadline',
  });
});

test('keeps a late read failure specific and preserves request cancellation', async () => {
  const { binaryPath, resolve } = await setup();
  const controller = new AbortController();
  let now = 0;
  const readBinary = async (filePath: string, options?: { signal?: AbortSignal }) => {
    if (filePath === binaryPath) {
      now = PACKAGED_BRIDGE_VERIFY_TIMEOUT_MS;
      if (options?.signal) controller.abort();
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return await readFile(filePath);
  };
  await expect(resolve({ readBinary }, undefined, () => now)).rejects.toMatchObject({
    failureKind: 'unsupported',
    failureCode: 'packaged-bridge-file-unreadable',
    details: { filePath: binaryPath },
  });
  now = 0;
  await expect(resolve({ readBinary }, controller.signal, () => now)).rejects.toMatchObject({
    failureKind: 'cancelled',
    failureCode: 'abort-signal',
  });
});
