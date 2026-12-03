import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import { parseConfig, REPO_ROOT } from './config.ts';
import { collectMetadata } from './metadata.ts';

// Device and toolchain probes spawn host tools; the origin of the measured CLI does not need them.
vi.mock('@agent-device/host-kit/command', () => ({
  runCmdSync: () => ({ exitCode: 1, stdout: '', stderr: '' }),
}));
vi.mock('../lib/bench-host.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/bench-host.ts')>()),
  readToolchain: () => ({ node: 'v0', os: 'test', arch: 'test', xcode: '' }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

function originWithCli(override: string) {
  vi.stubEnv('AGENT_DEVICE_PERF_CLI', override);
  return collectMetadata(parseConfig(['--platform', 'android', '--serial', 'emulator-5554']))
    .origin!;
}

/** A package that publishes `bin/agent-device.mjs`, and a second script beside it. */
function fakePackage(...segments: string[]) {
  const root = path.join(mkdtempForTestSync('perf-origin-'), ...segments);
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'agent-device',
      version: '9.9.9',
      bin: { 'agent-device': 'bin/agent-device.mjs' },
    }),
  );
  const bin = path.join(root, 'bin', 'agent-device.mjs');
  const other = path.join(root, 'bin', 'fake-cli.mjs');
  fs.writeFileSync(bin, '');
  fs.writeFileSync(other, '');
  return { bin, other };
}

test('a run measures at least three rounds, so every step can get a timing verdict', () => {
  assert.equal(parseConfig(['--udid', 'sim', '--rounds', '3']).rounds, 3);
  assert.throws(() => parseConfig(['--udid', 'sim', '--rounds', '2']), /--rounds must be .* >= 3/);
  assert.throws(
    () => parseConfig(['--platform', 'android', '--serial', 'emulator-5554', '--rounds', '1']),
    /--rounds must be .* >= 3/,
  );
});

test('each platform requires its device selector', () => {
  assert.throws(() => parseConfig(['--platform', 'ios']), /--udid is required/);
  assert.throws(() => parseConfig(['--platform', 'android']), /--serial is required/);
  assert.equal(
    parseConfig(['--platform', 'android', '--serial', 'emulator-5554']).serial,
    'emulator-5554',
  );
});

test('the default CLI is recorded as this checkout', () => {
  const { cli } = originWithCli('');
  assert.equal(cli.kind, 'checkout');
  assert.match((cli.kind === 'checkout' && cli.commit) || '', /^[0-9a-f]{40}$/);
});

test('an override into an installed package is recorded with its version, also through a link', () => {
  const { bin } = fakePackage('node_modules', 'agent-device');
  const link = path.join(mkdtempForTestSync('perf-origin-link-'), 'agent-device');
  fs.symlinkSync(bin, link);
  for (const override of [bin, link]) {
    const origin = originWithCli(override);
    assert.deepEqual(origin.cli, { kind: 'installed-package', version: '9.9.9' });
    // The SDK entry stays in the harness checkout.
    assert.notEqual(origin.sdk.kind, 'installed-package');
  }
});

test('an override that cannot be identified is recorded as unknown', () => {
  const installedPackage = fakePackage('node_modules', 'agent-device');
  const unpacked = fakePackage('unpacked');
  const overrides = [
    // Not the entry that the package publishes.
    installedPackage.other,
    path.join(REPO_ROOT, 'scripts', 'perf', 'cli.ts'),
    // Neither installed nor a git checkout.
    unpacked.bin,
    // Extra tokens, and a file that does not exist.
    `${installedPackage.bin} --flag`,
    path.join(REPO_ROOT, 'missing-cli.mjs'),
  ];
  for (const override of overrides) {
    assert.deepEqual(originWithCli(override).cli, { kind: 'unknown' }, override);
  }
});
