import type { DaemonRuntimeDepsInput } from './daemon-runtime-deps.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  DAEMON_STARTUP_EXIT_CODES,
  tryAcquireDaemonRegistration,
} from '@agent-device/daemon-contracts/daemon-registration-owner';
import { resolveDaemonPaths } from '@agent-device/daemon-contracts/daemon-resolution';
import {
  IOS_SIMULATOR,
  mkdtempForTestSync,
  WEB_DESKTOP_DEVICE,
  createTestHostEnvironment,
} from '@agent-device/test-kit';
import { webSessionDevice } from '@agent-device/kernel/device';
import { interactorResolution } from '../../core/interactor-resolution.ts';
import { daemonRuntimeDepsFixture } from '../../__tests__/support/daemon-runtime-deps-fixture.ts';
import { startDaemonRuntime } from './daemon-runtime.ts';
import { daemonStartupExitCode } from './server-lifecycle.ts';

// The server builds its own store, so capture that instance: the proof is about the store the
// server hands to the composition callbacks, not one the test fabricates.
const storeProbe = vi.hoisted(() => ({
  store: undefined as import('../../core/session-store.ts').SessionStore | undefined,
}));
vi.mock('../../core/session-store.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/session-store.ts')>();
  return {
    ...actual,
    SessionStore: class extends actual.SessionStore {
      constructor(...args: ConstructorParameters<typeof actual.SessionStore>) {
        super(...args);
        storeProbe.store = this;
      }
    },
  };
});

test('daemon startup installs the interactor resolution the composition supplied', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-interactor-composition-');
  const composed = Object.freeze({ resolve: vi.fn(async () => ({}) as never) });
  let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | null = null;
  try {
    runtime = await startDaemonRuntime({
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: '0',
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
      composeDeps: daemonRuntimeDepsFixture({ interactorResolution: composed }),
    });
    expect(runtime).not.toBeNull();

    await runtime.run(async () => {
      expect(interactorResolution()).toBe(composed);
      await interactorResolution().resolve(IOS_SIMULATOR, {});
    });
    expect(composed.resolve).toHaveBeenCalledOnce();
  } finally {
    await runtime?.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('a daemon attempt losing the lock shuts the providers down through the composition', async () => {
  const stateDir = mkdtempForTestSync('daemon-held-lock-');
  const held = await tryAcquireDaemonRegistration(resolveDaemonPaths(stateDir));
  if (held.status !== 'acquired') throw new Error('registration fixture refused');
  const shutdownProviderRuntimes = vi.fn(async () => {
    throw new Error('cleanup failed');
  });
  const refusal = await startDaemonRuntime({
    host: createTestHostEnvironment({ env: { AGENT_DEVICE_STATE_DIR: stateDir } }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
    composeDeps: daemonRuntimeDepsFixture({
      shutdownProviderRuntimes,
    }),
  }).catch((error: unknown) => error);
  expect(daemonStartupExitCode(refusal)).toBe(DAEMON_STARTUP_EXIT_CODES.busy);
  expect(shutdownProviderRuntimes).toHaveBeenCalledOnce();
  await held.owner.finish();
});

test('the server runs on the host it was given and hands that host to the composition', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-host-');
  const host = createTestHostEnvironment({
    env: {
      ...process.env,
      AGENT_DEVICE_STATE_DIR: stateDir,
      AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
    },
    cwd: '/agent-device-test/host-cwd',
  });
  let composed: DaemonRuntimeDepsInput | undefined;
  const fixtureDeps = daemonRuntimeDepsFixture();
  const runtime = await startDaemonRuntime({
    host,
    stderr: { write: () => {} },
    stdout: { write: () => {} },
    composeDeps: async (input) => {
      composed = input;
      return await fixtureDeps(input);
    },
  });
  try {
    assert.equal(composed?.host, host);
    assert.equal(composed?.baseDir, resolveDaemonPaths(stateDir).baseDir);
  } finally {
    await runtime?.close();
  }
});

/**
 * The one-assembly guarantee (#3431 review): the server owns the paths, the ADR 0029 policy load,
 * the session store, and the `assertShutdownAllowed` derivation, and passes them to the
 * composition factory. A server that dropped the derivation, loaded no policy, or wired the session
 * callbacks to a different store fails here.
 */
test('the server derives the policy gate and session callbacks and hands them to the composition', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-assembly-');
  const policyPath = path.join(stateDir, 'policy.json');
  fs.writeFileSync(
    policyPath,
    JSON.stringify({ version: 1, capabilities: { deny: ['device-shutdown'] } }),
  );
  const paths = resolveDaemonPaths(stateDir);
  let composed: DaemonRuntimeDepsInput | undefined;
  const fixtureDeps = daemonRuntimeDepsFixture();
  let runtime: Awaited<ReturnType<typeof startDaemonRuntime>> | null = null;
  try {
    runtime = await startDaemonRuntime({
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_POLICY: policyPath,
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
      composeDeps: async (input) => {
        composed = input;
        return await fixtureDeps(input);
      },
    });
    assert.ok(composed, 'the server must call the factory');
    // The server resolved the paths and loaded the operator's policy before composing anything.
    assert.equal(composed.baseDir, paths.baseDir);
    assert.equal(composed.sessionsDir, paths.sessionsDir);
    // The shutdown gate the composition threads into the runtime gateway refuses the denied capability.
    assert.throws(
      () => composed?.assertShutdownAllowed?.(),
      (error: unknown) =>
        (error as { details?: { reason?: string; rule?: string } }).details?.reason ===
          'DAEMON_POLICY_DENIED' &&
        (error as { details?: { rule?: string } }).details?.rule === 'capability',
    );
    // The web-session callback reads the one store the server built, so the deps closures and the
    // server can never disagree about which sessions are open.
    const store = storeProbe.store;
    assert.ok(store, 'the server must construct the store the callbacks read');
    store.publish('web-assembly', {
      name: 'web-assembly',
      device: webSessionDevice(WEB_DESKTOP_DEVICE, { name: 'web-assembly' }),
      createdAt: Date.now(),
      actions: [],
    });
    assert.deepEqual([...composed.openWebSessionNames()], ['p_web-assembly']);
    assert.equal(
      composed.resolveSessionDir('web-assembly'),
      store.resolveSessionDir('web-assembly'),
    );
    const ref = store.lookup('web-assembly')!;
    assert.deepEqual(composed.resolveSessionArtifacts('web-assembly', ref.lifetime.journalId), {
      outputPath: store.resolveAppLogPath(ref),
      pidPath: store.resolveAppLogPidPath(ref),
    });
    await runtime?.close();
    runtime = null;
  } finally {
    await runtime?.close();
  }
});

/**
 * A policy the operator names but that cannot be read stops startup through the same server,
 * before any runtime is composed: the typed stderr and exit are the server's, not the entry's.
 */
test('an unreadable policy stops the assembly before the factory is called', async () => {
  const stateDir = mkdtempForTestSync('agent-device-daemon-assembly-bad-policy-');
  let factoryCalls = 0;
  try {
    const refusal = await startDaemonRuntime({
      host: createTestHostEnvironment({
        env: {
          ...process.env,
          AGENT_DEVICE_STATE_DIR: stateDir,
          AGENT_DEVICE_DAEMON_POLICY: path.join(stateDir, 'missing-policy.json'),
          AGENT_DEVICE_DAEMON_SERVER_MODE: 'http',
        },
      }),
      stderr: { write: () => {} },
      stdout: { write: () => {} },
      composeDeps: async (input) => {
        factoryCalls += 1;
        return await daemonRuntimeDepsFixture()(input);
      },
    }).catch((error: unknown) => error);
    assert.equal(daemonStartupExitCode(refusal), 1);
    assert.equal(factoryCalls, 0, 'no runtime may be built under an unreadable policy');
    assert.match((refusal as Error).message, /policy/i);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// The runtime is the admission an embedded daemon, or one started by another build's launcher, is admitted
// by: nothing below it may be composed, locked or recovered on a root the rule refuses. An owned root that is
// merely open is repaired, so the shape that still refuses is one no mode change makes private.
test('a runtime refuses an unsafe state root before composing any runtime', async () => {
  const under = mkdtempForTestSync('daemon-unsafe-state-root-');
  const outside = path.join(under, 'outside');
  fs.mkdirSync(outside, { mode: 0o700 });
  const stateDir = path.join(under, 'state');
  fs.symlinkSync(outside, stateDir);
  const composeDeps = vi.fn(daemonRuntimeDepsFixture({}));

  const refusal = await startDaemonRuntime({
    host: createTestHostEnvironment({ env: { AGENT_DEVICE_STATE_DIR: stateDir } }),
    stderr: { write: () => {} },
    stdout: { write: () => {} },
    composeDeps,
  }).catch((error: unknown) => error);

  expect((refusal as { details?: Record<string, unknown> }).details).toMatchObject({
    reason: 'daemon_state_root_unsafe',
    problem: 'symlink',
    stateDir,
    component: stateDir,
  });
  expect(composeDeps).not.toHaveBeenCalled();
  // Nothing was written through the link: no record, no lock, no log.
  expect(fs.readdirSync(outside)).toEqual([]);
});
