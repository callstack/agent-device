import assert from 'node:assert/strict';
import { test } from 'vitest';
import { APP_LOG_ENVELOPE_FIXTURE } from './durable-resource-envelope.fixtures.ts';
import {
  createOpenResourceEnvelope,
  decodeDurableResourceEnvelope,
} from './durable-resource-envelope.ts';

test('neutral envelope decoding validates and freezes persisted JSON before facet selection', () => {
  const result = decodeDurableResourceEnvelope(
    JSON.parse(JSON.stringify(APP_LOG_ENVELOPE_FIXTURE)),
  );
  assert.equal(result.status, 'decoded');
  if (result.status !== 'decoded') return;

  assert.deepEqual(result.envelope, APP_LOG_ENVELOPE_FIXTURE);
  assert.ok(Object.isFrozen(result.envelope));
  assert.ok(Object.isFrozen(result.envelope.descriptor.body));
  assert.ok(Object.isFrozen(result.envelope.metadata));
});

test('an open resource envelope fences the starting session and keeps only device identity', () => {
  const envelope = createOpenResourceEnvelope('screen-recording', {
    device: {
      platform: 'apple',
      appleOs: 'ios',
      id: '00008130-000A',
      name: 'Test iPhone',
      kind: 'device',
      target: 'mobile',
      model: 'iPhone 15 Pro',
      osVersion: '18.0',
      booted: true,
      iosPhysicalDeviceBackend: 'coredevice',
    },
    owner: { kind: 'local-family', family: 'apple' },
    input: { sessionId: 'session-7', fence: { token: 'fence-3', generation: 3 } },
    descriptor: { version: 1, body: { pid: 7 } },
  });

  assert.deepEqual(envelope, {
    envelopeVersion: APP_LOG_ENVELOPE_FIXTURE.envelopeVersion,
    resourceKind: 'screen-recording',
    sessionId: 'session-7',
    device: {
      id: '00008130-000A',
      family: 'apple',
      appleOs: 'ios',
      kind: 'device',
      target: 'mobile',
      iosPhysicalDeviceBackend: 'coredevice',
    },
    owner: { kind: 'local-family', family: 'apple' },
    fence: { token: 'fence-3', generation: 3 },
    lifecycle: 'open',
    descriptor: { version: 1, body: { pid: 7 } },
  });
});

test('neutral envelope decoding retains invalid and unsupported-version evidence', () => {
  const invalid = decodeDurableResourceEnvelope({
    ...APP_LOG_ENVELOPE_FIXTURE,
    owner: { kind: 'provider-runtime', provider: 'webdriver', instance: '   ' },
  });
  assert.deepEqual(invalid, {
    status: 'unreattachable',
    reason: 'descriptor-invalid',
    message: 'Durable resource owner reference is invalid',
  });

  const unsupported = decodeDurableResourceEnvelope({
    ...APP_LOG_ENVELOPE_FIXTURE,
    envelopeVersion: 7,
  });
  assert.deepEqual(unsupported, {
    status: 'unreattachable',
    reason: 'descriptor-version-unsupported',
    message: 'Unsupported durable resource envelope version: 7',
    version: 7,
  });
});

test('neutral envelope accepts only open or completed persisted lifecycle states', () => {
  for (const lifecycle of ['open', 'completed']) {
    assert.equal(
      decodeDurableResourceEnvelope({ ...APP_LOG_ENVELOPE_FIXTURE, lifecycle }).status,
      'decoded',
    );
  }
  for (const lifecycle of ['starting', 'active', 'completing', 'cleanup-pending']) {
    assert.deepEqual(decodeDurableResourceEnvelope({ ...APP_LOG_ENVELOPE_FIXTURE, lifecycle }), {
      status: 'unreattachable',
      reason: 'descriptor-invalid',
      message: 'Durable resource lifecycle state is invalid',
    });
  }
});

test.each([
  {
    name: 'local owner for another family',
    device: {
      ...APP_LOG_ENVELOPE_FIXTURE.device,
      family: 'apple',
      appleOs: 'ios',
      kind: 'device',
    },
    owner: APP_LOG_ENVELOPE_FIXTURE.owner,
  },
  {
    name: 'Apple leaf on a non-Apple family',
    device: { ...APP_LOG_ENVELOPE_FIXTURE.device, appleOs: 'ios' },
  },
  {
    name: 'Apple physical backend on a non-Apple family',
    device: {
      ...APP_LOG_ENVELOPE_FIXTURE.device,
      kind: 'device',
      iosPhysicalDeviceBackend: 'coredevice',
    },
  },
  {
    name: 'Apple family without a leaf',
    device: {
      id: 'apple-1',
      family: 'apple',
      kind: 'device',
      target: 'mobile',
    },
  },
  {
    name: 'physical backend on an Apple simulator',
    device: {
      id: 'simulator-1',
      family: 'apple',
      appleOs: 'ios',
      kind: 'simulator',
      target: 'mobile',
      iosPhysicalDeviceBackend: 'xctest',
    },
  },
])('neutral envelope rejects impossible device/owner identity: $name', ({ device, owner }) => {
  const outcome = decodeDurableResourceEnvelope({
    ...APP_LOG_ENVELOPE_FIXTURE,
    device,
    owner: owner ?? { kind: 'provider-runtime', provider: 'cloud', instance: 'tenant-1' },
  });

  assert.equal(outcome.status, 'unreattachable');
  if (outcome.status === 'unreattachable') assert.equal(outcome.reason, 'descriptor-invalid');
});

test('neutral envelope canonicalizes persisted provider owner identity', () => {
  const outcome = decodeDurableResourceEnvelope({
    ...APP_LOG_ENVELOPE_FIXTURE,
    owner: {
      kind: 'provider-runtime',
      provider: '  webdriver ',
      instance: ' tenant-a  ',
    },
  });

  assert.equal(outcome.status, 'decoded');
  if (outcome.status !== 'decoded') return;
  assert.deepEqual(outcome.envelope.owner, {
    kind: 'provider-runtime',
    provider: 'webdriver',
    instance: 'tenant-a',
  });
});

test('neutral envelope refuses an owner kind it no longer runs instead of reassigning it', () => {
  assert.deepEqual(
    decodeDurableResourceEnvelope({
      ...APP_LOG_ENVELOPE_FIXTURE,
      owner: { kind: 'managed-local', instance: 'sim-a' },
    }),
    {
      status: 'unreattachable',
      reason: 'descriptor-invalid',
      message: 'Durable resource owner reference is invalid',
    },
  );
});
