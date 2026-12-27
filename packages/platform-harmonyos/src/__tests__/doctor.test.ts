import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { DoctorCheck } from '@agent-device/contracts/observability';
import path from 'node:path';
import { createHarmonyHostStub, createHarmonyToolchainRoot } from '../toolbox.fixtures.ts';
import { HARMONY_HDC_MISSING_HINT } from '../toolchain-hint.ts';
import { harmonyToolchainCheck } from '../doctor.ts';

test('HarmonyOS doctor reports the HDC version and the environment it read', async () => {
  const stub = createHarmonyHostStub();
  stub.answer({ stdout: 'HDC 3.2.0d\n' });

  const signal = new AbortController().signal;
  const check: DoctorCheck = await harmonyToolchainCheck(stub.toolbox.commands, signal);

  assert.deepEqual(check, {
    id: 'toolchain',
    status: 'pass',
    summary: 'HarmonyOS toolchain: HDC 3.2.0d.',
    evidence: {
      hdcVersion: 'HDC 3.2.0d',
      environmentSource: 'daemon-startup-environment',
      configuredRootEnvNames: [],
    },
  });
  assert.deepEqual(stub.commands[0], {
    executable: 'hdc',
    args: ['-v'],
    env: { PATH: '/usr/bin' },
    timeoutMs: 3_000,
    allowFailure: true,
    signal,
  });
});

test('HarmonyOS doctor probes the HDC a configured root carries', async () => {
  const root = createHarmonyToolchainRoot();
  const stub = createHarmonyHostStub({ env: { HDC_SDK_PATH: root, PATH: '/usr/bin' } });
  stub.answer({ stdout: 'HDC 3.2.0d\n' });

  const check = await harmonyToolchainCheck(stub.toolbox.commands);

  // A root outside the host PATH still answers its own version, because the probe names it, and the
  // evidence says the daemon's own startup environment is what holds that root.
  assert.equal(stub.commands[0]?.executable, path.join(root, 'hdc'));
  assert.equal(check.status, 'pass');
  assert.deepEqual(check.evidence, {
    hdcVersion: 'HDC 3.2.0d',
    environmentSource: 'daemon-startup-environment',
    configuredRootEnvNames: ['HDC_SDK_PATH'],
  });
});

test('HarmonyOS doctor reports an unusable toolchain as info with the install hint', async () => {
  const stub = createHarmonyHostStub();

  const check = await harmonyToolchainCheck(stub.toolbox.commands);

  assert.equal(check.status, 'info');
  assert.equal(check.hint, HARMONY_HDC_MISSING_HINT);
});

test('HarmonyOS doctor says which environment it read when no HDC answers', async () => {
  // The shell that ran doctor exported a root, the daemon never saw it, so the row has to name the
  // environment it actually probed rather than leave `hdcVersion: null` to be guessed at.
  const stub = createHarmonyHostStub({ env: { DEVECO_SDK_HOME: '/deveco', PATH: '/usr/bin' } });

  const check = await harmonyToolchainCheck(stub.toolbox.commands);

  assert.equal(check.status, 'info');
  assert.deepEqual(check.evidence, {
    hdcVersion: null,
    environmentSource: 'daemon-startup-environment',
    // Names the root configured in the daemon startup environment.
    configuredRootEnvNames: ['DEVECO_SDK_HOME'],
  });
  assert.doesNotMatch(JSON.stringify(check), /\/host-state/);
});

test('canceling an HDC probe preserves the caller reason', async () => {
  const controller = new AbortController();
  const { commands } = createHarmonyHostStub().toolbox;
  const run = async () => {
    controller.abort();
    throw new Error('probe stopped');
  };
  await assert.rejects(
    harmonyToolchainCheck({ ...commands, run }, controller.signal),
    (error) => error === controller.signal.reason,
  );
});
