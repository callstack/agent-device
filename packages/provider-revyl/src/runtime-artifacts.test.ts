import assert from 'node:assert/strict';
import { afterEach, test } from 'vitest';
import { revylSessionViewerUrl } from './credentials.ts';
import { revylSessionIdForLease } from './device.ts';
import {
  revylLease,
  startRevylFixtureBackend,
  type RevylFixtureBackend,
} from './revyl-backend.fixtures.ts';

const openBackends: RevylFixtureBackend[] = [];

afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((fixture) => fixture.close()));
});

test('artifacts names the session a lease rented, while it runs and after release', async () => {
  const fixture = await startRevylFixtureBackend();
  openBackends.push(fixture);
  const runtime = fixture.createRuntime();
  const lease = revylLease('android');
  const sessionId = revylSessionIdForLease('lease-1');

  await runtime.leaseLifecycle?.allocate?.(lease);
  const live = await runtime.cloudArtifacts?.listCloudArtifacts?.({ leaseId: 'lease-1' });
  await runtime.leaseLifecycle?.release?.(lease);
  const released = await runtime.cloudArtifacts?.listCloudArtifacts?.({ leaseId: 'lease-1' });

  // The fixture is not the public backend, so Revyl has no page to link, but the session is named.
  for (const result of [live, released]) {
    assert.equal(result?.providerSessionId, sessionId);
    assert.equal(result?.status, 'unavailable');
  }
  assert.equal(
    revylSessionViewerUrl('https://backend.revyl.ai', sessionId),
    `https://app.revyl.ai/sessions/${sessionId}`,
  );
  assert.equal(revylSessionViewerUrl(fixture.backendUrl, sessionId), undefined);
});
