import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { commandHostEnvironment } from '@agent-device/host-kit/command';
import {
  parseIntegerEnv,
  publishedMacOsAppBackend,
  withRuntimeStartup,
} from './server-lifecycle.ts';
import { tryAcquireDaemonRegistration } from '@agent-device/daemon-contracts/daemon-registration-owner';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import { createTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';

test.each(['bind', 'start'])(
  'startup rollback uses the host active at %s failure',
  async (phase) => {
    const initial = createTestHostEnvironment({
      env: { AGENT_DEVICE_HOSTED_ATTACHMENT: 'launch' },
    });
    const bound = createTestHostEnvironment({ env: {} });
    const failure = new Error(phase);
    let cleanupHost: ReturnType<typeof commandHostEnvironment> | undefined;
    await assert.rejects(
      withRuntimeStartup(
        initial,
        async (rollback) => {
          assert.equal(commandHostEnvironment(), initial);
          rollback.onRollback(() => {
            cleanupHost = commandHostEnvironment();
          });
          if (phase === 'bind') throw failure;
          return { host: bound };
        },
        async () => {
          assert.equal(commandHostEnvironment(), bound);
          throw failure;
        },
      ),
      (error) => error === failure,
    );
    assert.equal(cleanupHost, phase === 'bind' ? initial : bound);
  },
);

test('Provider-backed integration daemon lifecycle writes metadata and protects acquisitions', async () => {
  const root = mkdtempForTestSync('agent-device-daemon-lifecycle-');
  const infoPath = path.join(root, 'daemon.json');
  const logPath = path.join(root, 'daemon.log');
  const paths = resolveDaemonPaths(root);
  const attempt = await tryAcquireDaemonRegistration(paths);
  assert.equal(attempt.status, 'acquired');
  if (attempt.status !== 'acquired') throw new Error('registration refused');
  const { owner } = attempt;

  try {
    owner.publish({
      socketPort: 4210,
      httpPort: 4310,
      token: 'provider-scenario-token',
      version: '0.0.0-provider-scenario',
      codeOrigin: 'checkout',
      codeSignature: 'graph:1:abc',
    });

    assert.equal(fs.existsSync(logPath), true);
    const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    assert.equal(info.transport, 'dual');
    assert.equal(info.port, 4210);
    assert.equal(info.httpPort, 4310);
    assert.equal(info.token, 'provider-scenario-token');
    assert.equal(info.stateDir, root);

    owner.publish({
      httpPort: 4311,
      token: 'http-only-token',
      version: '0.0.0-provider-scenario',
      codeOrigin: 'checkout',
      codeSignature: 'graph:1:http',
    });
    const httpOnlyInfo = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    assert.equal(httpOnlyInfo.transport, 'http');
    assert.equal(httpOnlyInfo.port, undefined);
    assert.equal(httpOnlyInfo.httpPort, 4311);

    owner.publish({
      socketPort: 4211,
      token: 'socket-only-token',
      version: '0.0.0-provider-scenario',
      codeOrigin: 'checkout',
      codeSignature: 'graph:1:socket',
    });
    const socketOnlyInfo = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    assert.equal(socketOnlyInfo.transport, 'socket');
    assert.equal(socketOnlyInfo.port, 4211);
    assert.equal(socketOnlyInfo.httpPort, undefined);
    assert.equal((await tryAcquireDaemonRegistration(paths)).status, 'busy');

    assert.equal(parseIntegerEnv('10'), 10);
    assert.equal(parseIntegerEnv('1.5'), undefined);
    assert.equal(parseIntegerEnv(undefined), undefined);
    for (const raw of ['', '  ', '0x10', '1e3']) assert.equal(parseIntegerEnv(raw), undefined);
    assert.equal(parseIntegerEnv(' 5 '), 5);
  } finally {
    assert.deepEqual(await owner.finish(), { state: 'removed' });
    assert.equal(fs.existsSync(infoPath), false);
    assert.equal(fs.existsSync(paths.lockPath), false);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.for([
  ['darwin', 'native', 'native'],
  ['darwin', undefined, 'xctest'],
  ['darwin', ' ', 'xctest'],
  ['darwin', 'sideways', undefined],
  ['linux', 'native', undefined],
  ['win32', undefined, undefined],
] as const)(
  'a daemon on %s with macOS app backend %j publishes %s',
  ([platform, configured, published]) => {
    assert.equal(
      publishedMacOsAppBackend({ AGENT_DEVICE_MACOS_APP_BACKEND: configured }, platform),
      published,
    );
  },
);
