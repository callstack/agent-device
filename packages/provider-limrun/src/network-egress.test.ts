import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import { LimrunCaptureLifecycle } from './capture-lifecycle.ts';
import type { LimrunLeaseOwner, LimrunRuntimeSession } from './lease-ownership.ts';
import { openLimrunEgressRoute, startLimrunEgressRoute } from './network-egress.ts';
import { recordedProducerOutputs } from './producer-outputs.fixtures.ts';
import { refusal } from './refusal.fixtures.ts';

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

test('a lease keeps one egress route, and lists no artifact while it runs or after it ends', async () => {
  const client = tunnelClient();
  const owner = liveOwner(client);
  const captures = captureLifecycle(owner);
  const flags = { providerEgressHosts: 'api.example.com' };

  await openLimrunEgressRoute(captures, owner, flags);
  await openLimrunEgressRoute(captures, owner, flags);
  assert.equal(owner.capture?.phase, 'routing');
  assert.equal(client.startTunnel.mock.calls.length, 1);
  assert.equal(await captures.list(owner.lease.leaseId, owner.capture), undefined);

  assert.equal(await captures.end(owner), undefined);
  assert.equal(client.close.mock.calls.length, 1);
  assert.equal(owner.capture, undefined);
  assert.equal(await captures.list(owner.lease.leaseId, undefined), undefined);
});

test('egress and capture on one lease are refused, because an instance has one tunnel', async () => {
  const client = tunnelClient();
  const routed = liveOwner(client);
  const captures = captureLifecycle(routed);
  await openLimrunEgressRoute(captures, routed, { providerEgressHosts: 'api.example.com' });
  await assert.rejects(
    captures.start(routed, {
      kind: 'capture',
      hostList: undefined,
      outputs: recordedProducerOutputs(),
    }),
    refusal('INVALID_ARGS', 'limrun_egress_with_capture'),
  );

  const captured = liveOwner(client);
  captured.capture = {
    phase: 'capturing',
    output: recordedProducerOutputs().reserve('network-har', 'network.har'),
    capture: unusedCapture(),
  };
  await assert.rejects(
    openLimrunEgressRoute(captures, captured, { providerEgressHosts: 'api.example.com' }),
    refusal('INVALID_ARGS', 'limrun_egress_with_capture'),
  );
  assert.equal(client.startTunnel.mock.calls.length, 1);
});

test('an egress route that cannot open fails the allocation and leaves the lease no tunnel', async () => {
  const client = tunnelClient(new Error('tunnel handshake failed'));
  const owner = liveOwner(client);
  const captures = captureLifecycle(owner);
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

test('a start that joins an opening egress route is refused for the other kind or other hosts', async () => {
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  const client = tunnelClient(undefined, answered);
  const owner = liveOwner(client);
  const captures = captureLifecycle(owner);
  const opening = openLimrunEgressRoute(captures, owner, {
    providerEgressHosts: 'api.example.com',
  });
  await vi.waitFor(() => assert.equal(owner.capture?.phase, 'starting'));

  await assert.rejects(
    captures.start(owner, {
      kind: 'capture',
      hostList: undefined,
      outputs: recordedProducerOutputs(),
    }),
    refusal('INVALID_ARGS', 'limrun_egress_with_capture'),
  );
  await assert.rejects(
    openLimrunEgressRoute(captures, owner, { providerEgressHosts: '*.example.com' }),
    refusal('INVALID_ARGS', 'limrun_egress_hosts_changed'),
  );
  // The same host in another letter case joins the route being opened.
  const joining = openLimrunEgressRoute(captures, owner, {
    providerEgressHosts: 'API.example.com',
  });
  answer();
  await opening;
  await joining;
  assert.equal(owner.capture?.phase, 'routing');
  assert.equal(client.startTunnel.mock.calls.length, 1);
  await assert.rejects(
    openLimrunEgressRoute(captures, owner, { providerEgressHosts: 'other.example.com' }),
    refusal('INVALID_ARGS', 'limrun_egress_hosts_changed'),
  );
});

test('an egress host the tunnel binds nowhere closes the tunnel and refuses the route', async () => {
  const client = tunnelClient(undefined, undefined, [
    { id: '1', kind: 'domain', value: 'api.example.com' },
    {
      id: '2',
      kind: 'route',
      value: 'localhost:8085',
      binds: [{ address: '::1', status: 'conflict' }],
    },
  ]);
  const owner = liveOwner(client);
  await assert.rejects(
    openLimrunEgressRoute(captureLifecycle(owner), owner, {
      providerEgressHosts: 'api.example.com,localhost:8085',
    }),
    refusal('COMMAND_FAILED', 'limrun_egress_route_failed', {
      tunnelFailure: 'tunnel-start-failed',
    }),
  );
  assert.equal(client.close.mock.calls.length, 1);
  assert.equal(owner.capture, undefined);
});

test('a lease on an egress route does not count against the released capture records', async () => {
  const routed = liveOwner(tunnelClient());
  const captures = captureLifecycle(routed);
  await openLimrunEgressRoute(captures, routed, { providerEgressHosts: 'api.example.com' });
  for (let index = 0; index < 32; index += 1) {
    const released = liveOwner(tunnelClient(), `lease-released-${String(index)}`);
    released.capture = { phase: 'unavailable', reason: 'outputs-unavailable' };
    await captures.end(released);
  }
  assert.equal((await captures.list('lease-released-0', undefined))?.phase, 'unavailable');
});

function tunnelClient(failure?: Error, answered?: Promise<void>, selectors: unknown[] = []) {
  const close = vi.fn();
  const startTunnel = vi.fn(async (_options: Record<string, unknown>) => {
    await answered;
    if (failure) throw failure;
    return { tunnelId: 't1', selectors, close } as never;
  });
  return { startTunnel, close };
}

function captureLifecycle(owner: LimrunLeaseOwner) {
  return new LimrunCaptureLifecycle({
    liveSessionOf: (held) => held.session,
    heldOwners: () => [owner],
  });
}

function liveOwner(
  client: ReturnType<typeof tunnelClient>,
  leaseId = 'lease-egress',
): LimrunLeaseOwner {
  const lease = {
    leaseId,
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
  return {
    entries: () => [],
    harEntries: () => [],
    failures: async () => ({ count: 0, truncated: 0 }),
    close: vi.fn(),
  };
}
