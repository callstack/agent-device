import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { bindDaemonIdentityObserver, readProcessStartTime } from '@agent-device/host-kit/process';

const BIRTH_A = '1797717675:293870';
const BIRTH_B = '1797717676:293871';
const PROBE_PID = 4_242_424;
const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;

vi.mock('@agent-device/plugins/plugin-sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/plugins/plugin-sync')>();
  return {
    ...actual,
    resolveDarwinIdentityReader: vi.fn(async (env: NodeJS.ProcessEnv) => {
      if (env.AGENT_DEVICE_HOME === '/home-a') return observerFor(BIRTH_A);
      if (env.AGENT_DEVICE_HOME === '/home-b') return observerFor(BIRTH_B);
      return undefined;
    }),
  };
});

function observerFor(birth: string) {
  return {
    observe: () => ({
      status: 'found',
      errno: '',
      state: 'S',
      birth,
      command: null,
      commandOutcome: '',
      commandErrno: '',
    }),
    list: () => [],
  };
}

afterEach(() => {
  bindDaemonIdentityObserver(undefined);
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
  vi.restoreAllMocks();
  // The resolvers memoise per instance: every test gets fresh ones.
  vi.resetModules();
});

// The review's rule on the client routes: each owner answers from the reader its own home
// selected, concurrently and cached — and an empty answer shadows any process-wide binding.
test('each owner resolves its own home once, and concurrent scopes answer their own readers', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  const { createIdentityReaderResolver, withScopedIdentityReader } =
    await import('../daemon-client-identity.ts');
  const { resolveDarwinIdentityReader } = await import('@agent-device/plugins/plugin-sync');
  const home = (name: string) =>
    createIdentityReaderResolver(createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: name } }));
  const a = home('/home-a');
  const b = home('/home-b');
  const empty = home('/home-none');
  const readIn = (resolver: ReturnType<typeof home>) =>
    withScopedIdentityReader(resolver, () => readProcessStartTime(PROBE_PID));

  // A process-wide binding exists, the daemon's shape: no scope may leak into it, and it may not
  // leak out — the empty scope's read answers from the process table, not from this binding.
  bindDaemonIdentityObserver(observerFor('1797717674:293869'));
  const [fromA, fromB, fromEmpty] = await Promise.all([readIn(a), readIn(b), readIn(empty)]);
  assert.equal(fromA, `macos:${BIRTH_A}`);
  assert.equal(fromB, `macos:${BIRTH_B}`);
  // The probe pid names no process: the table answers nothing, proving the empty scope's read
  // never travelled through the process binding.
  assert.equal(fromEmpty, null);

  // A second owner of the same home shares one resolution, not a second read of the store.
  assert.equal(await readIn(a), `macos:${BIRTH_A}`);
  assert.equal(vi.mocked(resolveDarwinIdentityReader).mock.calls.length, 3);
  assert.deepEqual(
    vi.mocked(resolveDarwinIdentityReader).mock.calls.map(([env]) => env.AGENT_DEVICE_HOME),
    ['/home-a', '/home-b', '/home-none'],
  );
});
