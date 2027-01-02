import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type { AppleToolRequest } from '@agent-device/contracts/platform-runtime-host';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { appleAppDeploymentFacts, createAppleAppDeploymentOperations } from './runtime.ts';

const simulator: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'apple-media-simulator',
  name: 'iPhone',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

test.each([
  ['iPhone simulator', simulator, undefined],
  ['iPad simulator', { ...simulator, appleOs: 'ipados' }, undefined],
  ['physical iPhone', { ...simulator, kind: 'device' }, 'unsupported-device-kind'],
  ['tvOS', { ...simulator, appleOs: 'tvos', target: 'tv' }, 'unsupported-platform-leaf'],
  ['watchOS', { ...simulator, appleOs: 'watchos' }, 'unsupported-platform-leaf'],
  ['visionOS', { ...simulator, appleOs: 'visionos' }, 'unsupported-platform-leaf'],
  [
    'macOS',
    { ...simulator, appleOs: 'macos', kind: 'device', target: 'desktop' },
    'unsupported-platform-leaf',
  ],
] as const)('classifies the media fact for the %s leaf', (_name, device, reason) => {
  const runtimeDevice = device as DeviceInfo;
  const fact = appleAppDeploymentFacts(runtimeDevice).addMedia;
  expect(fact).toMatchObject(reason ? { available: false, reason } : { available: true });
  const operations = createAppleAppDeploymentOperations({
    host: {} as PlatformRuntimeHost,
    device: runtimeDevice,
    signal: new AbortController().signal,
  });
  expect(operations.addMedia !== undefined).toBe(reason === undefined);
});

function mediaRuntime(addMedia: (sentPath: string) => { exitCode: number; stderr: string }) {
  const sent: string[][] = [];
  const run = vi.fn(async (request: AppleToolRequest) => {
    sent.push([...request.args]);
    return { stdout: '', ...addMedia(request.args.at(-1)!) };
  });
  const operations = createAppleAppDeploymentOperations({
    host: { appleTools: { run } } as unknown as PlatformRuntimeHost,
    device: simulator,
    signal: new AbortController().signal,
  });
  return { sent, addMedia: operations.addMedia! };
}

function photoWithoutExtension(): string {
  const source = path.join(mkdtempForTestSync('agent-device-ios-media-'), 'my receipt');
  fs.writeFileSync(source, 'photo bytes');
  return source;
}

test('sends simctl a copy named after the content and removes the copy', async () => {
  const source = photoWithoutExtension();
  let sentPath = '';
  const runtime = mediaRuntime((file) => {
    sentPath = file;
    expect(fs.readFileSync(file, 'utf8')).toBe('photo bytes');
    return { exitCode: 0, stderr: '' };
  });

  await expect(
    runtime.addMedia({ path: source, name: 'my receipt', kind: 'photo', extension: 'png' }),
  ).resolves.toEqual({ fileName: 'my receipt.png' });

  expect(runtime.sent).toEqual([['addmedia', simulator.id, sentPath]]);
  expect(path.basename(sentPath)).toBe('my receipt.png');
  expect(fs.existsSync(path.dirname(sentPath))).toBe(false);
  expect(fs.existsSync(source)).toBe(true);
});

test.each([
  ['plain letters', 'a'.repeat(255)],
  ['letters of three bytes', '写'.repeat(255)],
])('shortens a name of %s to one that a file can have', async (_label, name) => {
  const runtime = mediaRuntime(() => ({ exitCode: 0, stderr: '' }));

  const { fileName } = await runtime.addMedia({
    path: photoWithoutExtension(),
    name,
    kind: 'photo',
    extension: 'jpg',
  });

  expect(Buffer.byteLength(fileName)).toBeLessThanOrEqual(255);
  expect(fileName.endsWith('.jpg')).toBe(true);
  expect(name.startsWith(fileName.slice(0, -4))).toBe(true);
});

test('reports a simctl failure and still removes the copy', async () => {
  let sentPath = '';
  const runtime = mediaRuntime((file) => {
    sentPath = file;
    return { exitCode: 134, stderr: 'NSInvalidArgumentException' };
  });

  await expect(
    runtime.addMedia({
      path: photoWithoutExtension(),
      name: 'clip',
      kind: 'video',
      extension: 'mp4',
    }),
  ).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'Adding the video to the simulator failed',
    details: { exitCode: 134 },
  });
  expect(fs.existsSync(path.dirname(sentPath))).toBe(false);
});
