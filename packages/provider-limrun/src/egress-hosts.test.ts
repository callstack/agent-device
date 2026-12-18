import assert from 'node:assert/strict';
import { test } from 'vitest';
import { readLimrunEgressHosts } from './egress-hosts.ts';

test('the egress hosts are routed as listed, with nothing added', () => {
  assert.equal(readLimrunEgressHosts(undefined), undefined);
  assert.equal(readLimrunEgressHosts({}), undefined);
  assert.deepEqual(readLimrunEgressHosts({ providerEgressHosts: 'api.example.com' }), [
    'api.example.com',
  ]);
  assert.deepEqual(
    readLimrunEgressHosts({
      providerEgressHosts: ' api.example.com , *.cdn.example.com,localhost:8081',
    }),
    ['api.example.com', '*.cdn.example.com', 'localhost:8081'],
  );
});

test('an empty entry is refused with a typed reason', () => {
  for (const value of ['', 'api.example.com,', 'api.example.com,,cdn.example.com', ' ']) {
    assert.throws(
      () => readLimrunEgressHosts({ providerEgressHosts: value }),
      refusal('INVALID_ARGS', 'limrun_egress_empty_entry'),
    );
  }
});

test('64 domains are accepted and a 65th is refused; localhost routes are not domains', () => {
  const domains = Array.from({ length: 64 }, (_, index) => `host-${index}.example.com`);
  const withRoute = [...domains, 'localhost:8081'].join(',');
  assert.equal(readLimrunEgressHosts({ providerEgressHosts: withRoute })?.length, 65);
  assert.throws(
    () =>
      readLimrunEgressHosts({
        providerEgressHosts: [...domains, 'one-more.example.com'].join(','),
      }),
    refusal('INVALID_ARGS', 'limrun_egress_too_many_domains', { limit: 64 }),
  );
});

test('egress beside a network capture is refused, because an instance has one tunnel', () => {
  assert.throws(
    () =>
      readLimrunEgressHosts({ providerEgressHosts: 'api.example.com', providerNetworkLogs: true }),
    refusal('INVALID_ARGS', 'limrun_egress_with_capture'),
  );
  // A capture opt-in that is off does not conflict.
  assert.deepEqual(
    readLimrunEgressHosts({ providerEgressHosts: 'api.example.com', providerNetworkLogs: false }),
    ['api.example.com'],
  );
});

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
