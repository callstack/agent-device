import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { createTestHostEnvironment } from '@agent-device/test-kit';
import { bindDaemonIdentityObserver, readProcessStartTime } from '@agent-device/host-kit/process';

const BIRTH_A = '1797717675:293870';
const BIRTH_B = '1797717676:293871';
const PROBE_PID = 4_242_424;
const HOST_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
const { seam } = vi.hoisted(() => ({ seam: { abort: undefined as (() => void) | undefined } }));

// Typed cancellation evidence: the reason the request guard names, never its text.
const canceled = (error: unknown): boolean =>
  (error as { details?: { reason?: string } }).details?.reason === 'request_canceled';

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

// The bind seam: the one await between the last pre-dispatch wait and the dispatch itself.
vi.mock('@agent-device/host-kit/process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/process')>();
  return {
    ...actual,
    bindDarwinIdentityObserver: vi.fn(
      async (observer: Parameters<typeof actual.bindDarwinIdentityObserver>[0]) => {
        seam.abort?.();
        return await actual.bindDarwinIdentityObserver(observer);
      },
    ),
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

afterEach(async () => {
  seam.abort = undefined;
  await bindDaemonIdentityObserver(undefined);
  Object.defineProperty(process, 'platform', HOST_PLATFORM);
  vi.restoreAllMocks();
  // The resolvers memoise per instance: every test gets fresh ones.
  vi.resetModules();
});

// Each owner answers from the reader its own home selected, concurrently and cached; an empty
// answer shadows any process-wide binding.
test('each owner resolves its own home once, and concurrent scopes answer their own readers', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  const { createIdentityReaderResolver, withScopedIdentityReader } = await import('../index.ts');
  const { resolveDarwinIdentityReader } = await import('@agent-device/plugins/plugin-sync');
  const home = (name: string) =>
    createIdentityReaderResolver(createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: name } }));
  const a = home('/home-a');
  const b = home('/home-b');
  const empty = home('/home-none');
  const readIn = (resolver: ReturnType<typeof home>) =>
    withScopedIdentityReader(resolver, async () => readProcessStartTime(PROBE_PID));

  // A process-wide binding exists, the daemon's shape: no scope may leak into it, and it may not
  // leak out — the empty scope's read answers from the process table, not from this binding.
  await bindDaemonIdentityObserver(observerFor('1797717674:293869'));
  const [fromA, fromB, fromEmpty] = await Promise.all([readIn(a), readIn(b), readIn(empty)]);
  assert.equal(fromA, `macos:${BIRTH_A}`);
  assert.equal(fromB, `macos:${BIRTH_B}`);
  // The probe pid names no process: the table answers nothing, proving the empty scope's read
  // never travelled through the process binding.
  assert.equal(fromEmpty, null);

  // A second owner of the same home shares one resolution, not a second read of the store.
  assert.equal(await readIn(a), `macos:${BIRTH_A}`);
  assert.equal(vi.mocked(resolveDarwinIdentityReader).mock.calls.length, 3);
});

// A cancelled wait releases at once, and neither a late factory answer nor a cancellation at the
// bind seam dispatches.
test('a cancelled resolution releases the caller and never dispatches a late factory answer', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  const { createIdentityReaderResolver, withScopedIdentityReader } = await import('../index.ts');
  const { resolveDarwinIdentityReader } = await import('@agent-device/plugins/plugin-sync');
  let release: (() => void) | undefined;
  vi.mocked(resolveDarwinIdentityReader).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return observerFor(BIRTH_A);
  });
  const resolver = createIdentityReaderResolver(
    createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/home-a' } }),
  );
  const controller = new AbortController();
  let dispatched = false;
  const pending = withScopedIdentityReader(
    resolver,
    async () => {
      dispatched = true;
      return 'ran';
    },
    controller.signal,
  );
  // The expectation attaches before the abort, so the settling is never unhandled.
  const rejection = assert.rejects(pending, canceled);
  await vi.waitFor(() => assert.ok(release, 'the resolution reached the factory'));
  controller.abort();
  await rejection;
  release?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(dispatched, false);
});

// A cancellation that lands while the observer binds still beats the dispatch.
test('a cancellation at the bind seam never dispatches', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  const { createIdentityReaderResolver, withScopedIdentityReader } = await import('../index.ts');
  const controller = new AbortController();
  seam.abort = () => controller.abort();
  let dispatched = false;
  const pending = withScopedIdentityReader(
    createIdentityReaderResolver(
      createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/home-a' } }),
    ),
    async () => {
      dispatched = true;
      return 'ran';
    },
    controller.signal,
  );
  // The expectation attaches before the bind aborts, so the settling is never unhandled.
  const rejection = assert.rejects(pending, canceled);
  await rejection;
  assert.equal(dispatched, false);
});

// A missing or rejected answer is not memoised: the same owner retries, and only a resolved
// observer is cached, so an explicit selection after a miss is picked up.
test('a miss and a rejection retry, while a resolved observer is cached', async () => {
  Object.defineProperty(process, 'platform', { ...HOST_PLATFORM, value: 'darwin' });
  const { createIdentityReaderResolver } = await import('../index.ts');
  const { resolveDarwinIdentityReader } = await import('@agent-device/plugins/plugin-sync');
  const mocked = vi.mocked(resolveDarwinIdentityReader);
  // The store mock is shared across the suite, so clear it here: the absolute retry counts below
  // then measure this owner alone, not any earlier test's calls.
  mocked.mockClear();
  const resolver = createIdentityReaderResolver(
    createTestHostEnvironment({ env: { AGENT_DEVICE_HOME: '/home-late' } }),
  );

  // A miss (no selection) is not a permanent answer: it retries.
  mocked.mockImplementation(async () => undefined);
  assert.equal(await resolver.resolve(), undefined);
  assert.equal(await resolver.resolve(), undefined);
  assert.equal(mocked.mock.calls.length, 2, 'a miss retries rather than serving a cached absence');

  // A rejection is not memoised either: it retries.
  mocked.mockImplementation(async () => {
    throw new Error('store unavailable');
  });
  await assert.rejects(resolver.resolve());
  await assert.rejects(resolver.resolve());
  assert.equal(
    mocked.mock.calls.length,
    4,
    'a rejection retries rather than serving a cached failure',
  );

  // An explicit selection lands: the owner picks it up, and the observer is then cached.
  const observer = observerFor(BIRTH_A);
  mocked.mockImplementation(async () => observer);
  assert.equal(await resolver.resolve(), observer);
  assert.equal(await resolver.resolve(), observer);
  assert.equal(mocked.mock.calls.length, 5, 'the resolved observer is cached, not re-read');
});
