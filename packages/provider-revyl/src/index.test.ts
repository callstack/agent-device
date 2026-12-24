import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import type { ProviderPluginHost, AgentDevicePlugin } from 'agent-device/plugins';
import type { CliFlags } from '@agent-device/contracts/command';
import { AppError } from '@agent-device/kernel/errors';
import revyl from './index.ts';

function providerOf<P extends AgentDevicePlugin>(plugin: P) {
  const [contribution] = plugin.contributes;
  if (contribution.kind !== 'provider') throw new Error('expected a provider contribution');
  return contribution as Extract<P['contributes'][number], { kind: 'provider' }>;
}

import { startRevylFixtureBackend, type RevylFixtureBackend } from './revyl-backend.fixtures.ts';
import { REVYL_DEFAULT_BACKEND_URL } from './credentials.ts';
import { resolveRevylRuntimeInstance } from './runtime-instance.ts';

const openBackends: RevylFixtureBackend[] = [];

async function backend() {
  const started = await startRevylFixtureBackend();
  openBackends.push(started);
  return started;
}

afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((fixture) => fixture.close()));
});

function host(env: Readonly<Record<string, string | undefined>>): ProviderPluginHost {
  return {
    env,
    cwd: '/tmp',
    clientVersion: '0.0.0-test',
    diagnostics: { emit: () => {} },
    createError: (code: string, message: string) => new Error(`${code}: ${message}`),
  } as unknown as ProviderPluginHost;
}

const PROFILE_FLAGS = {
  platform: 'ios',
  providerApp: 'https://apps.test/app.zip',
} as CliFlags;

/** Runs one plugin configuration's `verify`, which authenticates against the backend it resolves. */
async function verifyWith(
  options: Parameters<typeof revyl>[0],
  env: Readonly<Record<string, string | undefined>>,
) {
  const connection = providerOf(revyl(options)).connection;
  if (!connection?.verify) throw new Error('Revyl declares a verify callback');
  return await connection.verify({ flags: PROFILE_FLAGS, host: host(env) } as never);
}

test('the plugin declares only the variables it still reads from the environment', () => {
  assert.deepEqual(providerOf(revyl()).credentials?.variables, ['REVYL_API_KEY', 'REVYL_API_URL']);
  // A variable an option carries is no longer one the daemon compares against the shell, so a
  // host-provided key is not reported as a rotated credential.
  assert.deepEqual(providerOf(revyl({ apiKey: 'k' })).credentials?.variables, ['REVYL_API_URL']);
  assert.deepEqual(providerOf(revyl({ apiUrl: 'https://backend.test' })).credentials?.variables, [
    'REVYL_API_KEY',
  ]);
  assert.deepEqual(
    providerOf(revyl({ apiKey: 'k', apiUrl: 'https://backend.test' })).credentials?.variables,
    [],
  );
});

test('the plugin declares what a Revyl lease is and is not', () => {
  const capabilities = providerOf(revyl()).connection?.capabilities;
  assert.deepEqual(capabilities, {
    leaseKind: 'direct-device-provider',
    requiresAppAttachment: false,
    requiresRemoteDaemon: false,
    // Revyl's artifact is the session page, live and after the session ends. Revyl installs the app at
    // start rather than attaching one to a device that is already up.
    supportsArtifacts: true,
    supportsDeferredAppSelection: false,
    supportsDirectPortReverse: false,
    usesCloudWebDriverLease: false,
    holdsCloudDevice: true,
  });
});

test('each credential option replaces only its own variable', async () => {
  const fixture = await backend();

  // `apiUrl` alone: the option names the backend, the key still comes from the environment.
  await verifyWith({ apiUrl: fixture.backendUrl }, { REVYL_API_KEY: 'env-key' });
  assert.equal(fixture.requests.at(-1)?.authorization, 'Bearer env-key');

  // `apiKey` alone: the option names the key, the URL still comes from the environment.
  const urlOnly = providerOf(revyl({ apiKey: 'option-key' })).connection;
  if (!urlOnly?.verify) throw new Error('Revyl declares a verify callback');
  await urlOnly.verify({
    flags: PROFILE_FLAGS,
    host: host({ REVYL_API_KEY: 'env-key', REVYL_API_URL: fixture.backendUrl }),
  } as never);
  assert.equal(fixture.requests.at(-1)?.authorization, 'Bearer option-key');

  // Neither option: the environment answers both, which is the path a CLI or MCP session takes.
  await verifyWith({}, { REVYL_API_KEY: 'env-key', REVYL_API_URL: fixture.backendUrl });
  assert.equal(fixture.requests.at(-1)?.authorization, 'Bearer env-key');
});

test('a plugin with no key in either place refuses before it reaches the backend', async () => {
  const fixture = await backend();
  await assert.rejects(
    async () => await verifyWith({ apiUrl: fixture.backendUrl }, {}),
    (error: unknown) =>
      error instanceof AppError &&
      error.message.includes('requires a Revyl API key') &&
      JSON.stringify(error.details?.variables) === JSON.stringify(['REVYL_API_KEY']),
  );
  assert.deepEqual(fixture.paths(), []);
});

test('setup builds the runtime and owner from the credential options, not the environment', async () => {
  const fixture = await backend();
  // The environment holds neither variable, so only the options can reach the runtime it builds.
  const plugin = revyl({ apiKey: 'option-key', apiUrl: fixture.backendUrl });
  const setup = await providerOf(plugin).setup(host({}));
  assert.ok('runtime' in setup);

  // The owner identity hashes the key and the origin together, so this equality says both came from
  // the options. A runtime built from another credential would be a second owner for one account,
  // and the two would race over the same sessions.
  assert.equal(
    setup.platformModule.owner.instance,
    resolveRevylRuntimeInstance({ apiKey: 'option-key', backendUrl: fixture.backendUrl }),
  );
  assert.equal(setup.runtime.provider, 'revyl');
  assert.equal(setup.runtime.rentalRecoveryPrincipal, setup.platformModule.owner.instance);
  await setup.runtime.shutdown();
});

test('one account and origin is one runtime identity whatever the URL spelling', () => {
  const base = resolveRevylRuntimeInstance({ apiKey: 'k', backendUrl: REVYL_DEFAULT_BACKEND_URL });
  // Trailing slash, and the default spelled out, are one account against one origin. Two identities
  // would let two runtimes each claim an owner and race over the same sessions.
  assert.equal(
    resolveRevylRuntimeInstance({ apiKey: 'k', backendUrl: 'https://backend.revyl.ai/' }),
    base,
  );
  assert.equal(resolveRevylRuntimeInstance({ apiKey: 'k' }), base);
  assert.notEqual(resolveRevylRuntimeInstance({ apiKey: 'other' }), base);
  assert.notEqual(
    resolveRevylRuntimeInstance({ apiKey: 'k', backendUrl: 'https://staging.revyl.test' }),
    base,
  );
  // The identity is a hash, never the key: it travels into diagnostics. The pin keeps a reordered or
  // renamed principal field from re-identifying every Revyl owner without a test noticing.
  assert.equal(base, 'principal-f22648ac37319e6167fe173ccefb0d9c093c4b80f96c3d757c646468b6f83957');
});
