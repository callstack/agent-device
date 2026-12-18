import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { LimrunCaptureLifecycle } from './capture-lifecycle.ts';
import type { LimrunLeaseOwner, LimrunRuntimeSession } from './lease-ownership.ts';
import { openLimrunEgressRoute, startLimrunEgressRoute } from './network-egress.ts';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';

test('an egress route opens the tunnel for exactly the listed hosts, uninspected', async () => {
  const client = tunnelClient();
  const opened = await startLimrunEgressRoute(client, ['api.example.com', 'localhost:8081']);
  assert.equal(opened.ok, true);
  // No public-TLD wildcard is added, and only the listed Metro route rides along.
  assert.deepEqual(client.startTunnel.mock.calls, [
    [{ selectors: ['api.example.com', 'localhost:8081'], inspection: { enabled: false } }],
  ]);
});

test('an egress host the tunnel does not accept is refused before a tunnel is opened', async () => {
  const client = tunnelClient();
  const opened = await startLimrunEgressRoute(client, ['not a host']);
  assert.equal(opened.ok ? undefined : opened.reason, 'invalid-hosts');
  assert.equal(client.startTunnel.mock.calls.length, 0);
});

test('a lease keeps one egress route, lists no artifact, and writes no HAR when it ends', async () => {
  const harDir = mkdtempForTestSync('limrun-egress-');
  const client = tunnelClient();
  const owner = liveOwner(client);
  const captures = captureLifecycle(owner, harDir);
  const flags = { providerEgressHosts: 'api.example.com' };

  await openLimrunEgressRoute(captures, owner, flags);
  await openLimrunEgressRoute(captures, owner, flags);
  assert.equal(owner.capture?.phase, 'routing');
  assert.equal(client.startTunnel.mock.calls.length, 1);
  assert.equal(await captures.list(owner.lease.leaseId, owner.capture), undefined);

  assert.equal(await captures.end(owner), undefined);
  assert.equal(client.close.mock.calls.length, 1);
  assert.equal(owner.capture, undefined);
  assert.deepEqual(fs.readdirSync(harDir), []);
});

test('egress and capture on one lease are refused, because an instance has one tunnel', async () => {
  const client = tunnelClient();
  const routed = liveOwner(client);
  const captures = captureLifecycle(routed, mkdtempForTestSync('limrun-egress-'));
  await openLimrunEgressRoute(captures, routed, { providerEgressHosts: 'api.example.com' });
  await assert.rejects(
    captures.start(routed, { kind: 'capture', hostList: undefined }),
    refusal('INVALID_ARGS', 'limrun_egress_with_capture'),
  );

  const captured = liveOwner(client);
  captured.capture = { phase: 'capturing', harPath: '/tmp/capture.har', capture: unusedCapture() };
  await assert.rejects(
    openLimrunEgressRoute(captures, captured, { providerEgressHosts: 'api.example.com' }),
    refusal('INVALID_ARGS', 'limrun_egress_with_capture'),
  );
  assert.equal(client.startTunnel.mock.calls.length, 1);
});

test('an egress route that cannot open fails the allocation and leaves the lease no tunnel', async () => {
  const client = tunnelClient(new Error('tunnel handshake failed'));
  const owner = liveOwner(client);
  const captures = captureLifecycle(owner, undefined);
  await assert.rejects(
    openLimrunEgressRoute(captures, owner, { providerEgressHosts: 'api.example.com' }),
    refusal('COMMAND_FAILED', 'limrun_egress_route_failed', {
      tunnelFailure: 'tunnel-start-failed',
    }),
  );
  assert.equal(owner.capture, undefined);

  await assert.rejects(
    openLimrunEgressRoute(captures, owner, { providerEgressHosts: 'not a host' }),
    refusal('INVALID_ARGS', 'limrun_egress_invalid_hosts', { tunnelFailure: 'invalid-hosts' }),
  );
});

function tunnelClient(failure?: Error) {
  const close = vi.fn();
  const startTunnel = vi.fn(async (_options: Record<string, unknown>) => {
    if (failure) throw failure;
    return { tunnelId: 't1', selectors: [], close } as never;
  });
  return { startTunnel, close };
}

function captureLifecycle(owner: LimrunLeaseOwner, harDir: string | undefined) {
  return new LimrunCaptureLifecycle({
    harDir,
    liveSessionOf: (held) => held.session,
    heldOwners: () => [owner],
  });
}

function liveOwner(client: ReturnType<typeof tunnelClient>): LimrunLeaseOwner {
  const lease = {
    leaseId: 'lease-egress',
    tenantId: 'team-a',
    runId: 'run-a',
    backend: 'android-instance',
    leaseProvider: 'limrun',
    createdAt: 1,
    heartbeatAt: 1,
    expiresAt: 60_001,
  } satisfies DeviceLease;
  return {
    lease,
    platform: 'android',
    state: { phase: 'live' },
    session: { client } as unknown as LimrunRuntimeSession,
    capture: undefined,
  } as unknown as LimrunLeaseOwner;
}

function unusedCapture() {
  return { entries: () => [], failures: async () => ({ count: 0, truncated: 0 }), close: vi.fn() };
}

/** Matches a refusal by its code and typed reason, and any other details it must carry. */
function refusal(code: string, reason: string, details: Record<string, unknown> = {}) {
  return (error: unknown) => {
    const refused = error as { code?: unknown; details?: Record<string, unknown> };
    return (
      refused.code === code &&
      refused.details?.reason === reason &&
      Object.entries(details).every(([key, value]) => refused.details?.[key] === value)
    );
  };
}
