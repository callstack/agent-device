import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { revylSessionIdForLease } from './device.ts';
import {
  revylLease,
  startRevylFixtureBackend,
  type RevylFixtureBackend,
} from './revyl-backend.fixtures.ts';
import { createRevylRuntime } from './runtime.ts';

const PUBLIC_BACKEND = 'https://backend.revyl.ai';
const openBackends: RevylFixtureBackend[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(openBackends.splice(0).map((fixture) => fixture.close()));
});

async function startFixture(): Promise<RevylFixtureBackend> {
  const fixture = await startRevylFixtureBackend();
  openBackends.push(fixture);
  return fixture;
}

/** A runtime configured for the public backend whose requests the fixture answers. */
function publicBackendRuntime(fixture: RevylFixtureBackend) {
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== PUBLIC_BACKEND) return realFetch(input, init);
    return realFetch(new URL(`${url.pathname}${url.search}`, fixture.backendUrl), init);
  });
  return createRevylRuntime({
    apiKey: 'test-key',
    backendUrl: PUBLIC_BACKEND,
    clientVersion: '0.0.0-test',
  }).runtime;
}

test('artifacts and close link the Revyl page of a public-backend session, live and released', async () => {
  const fixture = await startFixture();
  const runtime = publicBackendRuntime(fixture);
  const lease = revylLease('android');
  const sessionId = revylSessionIdForLease('lease-1');
  const viewerUrl = `https://app.revyl.ai/sessions/${sessionId}`;

  await runtime.leaseLifecycle?.allocate?.(lease);
  const live = await runtime.cloudArtifacts?.listCloudArtifacts?.({ leaseId: 'lease-1' });
  const closed = await runtime.leaseLifecycle?.release?.(lease);
  const released = await runtime.cloudArtifacts?.listCloudArtifacts?.({ leaseId: 'lease-1' });

  assert.equal(closed?.release, 'confirmed');
  assert.equal(closed?.provider?.viewerUrl, viewerUrl);
  for (const result of [live, released]) {
    assert.equal(result?.status, 'ready');
    assert.equal(result?.providerSessionId, sessionId);
    assert.deepEqual(
      result?.cloudArtifacts.map(({ kind, url, availability }) => ({ kind, url, availability })),
      [{ kind: 'provider-session', url: viewerUrl, availability: 'ready' }],
    );
  }
});

test('artifacts keep the page of a lease closed after 64 later leases started and closed', async () => {
  const fixture = await startFixture();
  const runtime = publicBackendRuntime(fixture);
  const first = revylLease('android', 'lease-first');
  const viewerUrl = `https://app.revyl.ai/sessions/${revylSessionIdForLease('lease-first')}`;

  await runtime.leaseLifecycle?.allocate?.(first);
  for (let index = 0; index < 64; index += 1) {
    const later = revylLease('android', `lease-later-${index}`);
    await runtime.leaseLifecycle?.allocate?.(later);
    await runtime.leaseLifecycle?.release?.(later);
  }
  await runtime.leaseLifecycle?.release?.(first);
  const released = await runtime.cloudArtifacts?.listCloudArtifacts?.({ leaseId: 'lease-first' });

  assert.equal(released?.status, 'ready');
  assert.deepEqual(
    released?.cloudArtifacts.map(({ url }) => url),
    [viewerUrl],
  );
});

test('a session on another backend is named but gets no Revyl page', async () => {
  const fixture = await startFixture();
  const runtime = fixture.createRuntime();
  const lease = revylLease('android');

  const allocated = await runtime.leaseLifecycle?.allocate?.(lease);
  const live = await runtime.cloudArtifacts?.listCloudArtifacts?.({ leaseId: 'lease-1' });
  await runtime.leaseLifecycle?.release?.(lease);

  assert.equal(allocated?.viewerUrl, undefined);
  assert.equal(live?.providerSessionId, revylSessionIdForLease('lease-1'));
  assert.equal(live?.status, 'unavailable');
  assert.deepEqual(live?.cloudArtifacts, []);
});
