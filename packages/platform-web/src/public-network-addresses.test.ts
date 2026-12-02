import assert from 'node:assert/strict';
import { test } from 'vitest';
import { admitPublicDestinationAddress, type ResolvedAddress } from './public-network-addresses.ts';

const noInterfaces = {};

function literal(hostname: string) {
  return admitPublicDestinationAddress(hostname, [], noInterfaces);
}

test('admits only public numeric IPv4 destinations after canonicalization', () => {
  assert.deepEqual(literal('8.8.8.8'), {
    ok: true,
    hostname: '8.8.8.8',
    address: '8.8.8.8',
    family: 4,
  });
  assert.deepEqual(literal('2001:4860:4860::8888'), {
    ok: false,
    reason: 'non_public_address',
  });
  assert.deepEqual(literal('2606:4700:4700::1111'), {
    ok: false,
    reason: 'non_public_address',
  });
  assert.deepEqual(literal('::ffff:8.8.8.8'), {
    ok: true,
    hostname: '::ffff:808:808',
    address: '8.8.8.8',
    family: 4,
  });
});

test('refuses reserved and host-local numeric destinations, including IPv4 URL variants', () => {
  for (const hostname of [
    '0.0.0.0',
    '10.1.2.3',
    '100.100.100.200',
    '127.0.0.1',
    '127.1',
    '0177.0.0.1',
    '0x7f000001',
    '2130706433',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '64:ff9b::1',
    '2001::1',
    '2001:db8::1',
    '2002::1',
    '2d00::1',
    '3000::1',
    '3ffe::1',
    '3fff::1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
  ]) {
    assert.deepEqual(literal(hostname), { ok: false, reason: 'non_public_address' }, hostname);
  }
});

test('refuses malformed destinations and mixed or invalid DNS answer sets', () => {
  for (const hostname of ['', 'user@host.test', 'host.test/path', 'host.test:80', 'fe80::1%en0']) {
    assert.deepEqual(literal(hostname), { ok: false, reason: 'invalid_destination' }, hostname);
  }
  assert.deepEqual(admitPublicDestinationAddress('public.test', [], noInterfaces), {
    ok: false,
    reason: 'invalid_destination',
  });
  const mixed: ResolvedAddress[] = [
    { address: '8.8.8.8', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  assert.deepEqual(admitPublicDestinationAddress('public.test', mixed, noInterfaces), {
    ok: false,
    reason: 'non_public_address',
  });
  assert.deepEqual(
    admitPublicDestinationAddress('public.test', [...mixed].reverse(), noInterfaces),
    {
      ok: false,
      reason: 'non_public_address',
    },
  );
  assert.deepEqual(
    admitPublicDestinationAddress('public.test', [{ address: '8.8.8.8', family: 6 }], noInterfaces),
    { ok: false, reason: 'invalid_destination' },
  );
  assert.deepEqual(
    admitPublicDestinationAddress(
      'public.test',
      [{ address: '2001:db8:64::808:808', family: 6 }],
      noInterfaces,
    ),
    { ok: false, reason: 'non_public_address' },
  );
  assert.deepEqual(
    admitPublicDestinationAddress(
      'public.test',
      [{ address: '::ffff:127.0.0.1', family: 6 }],
      noInterfaces,
    ),
    { ok: false, reason: 'non_public_address' },
  );
  assert.deepEqual(
    admitPublicDestinationAddress(
      'public.test',
      [{ address: '::ffff:8.8.8.8', family: 6 }],
      noInterfaces,
    ),
    { ok: true, hostname: 'public.test', address: '8.8.8.8', family: 4 },
  );
});

test('refuses public addresses assigned to the daemon host, including mapped IPv4', () => {
  const interfaces = {
    en0: [{ address: '8.8.8.8' }, { address: '2001:4860:4860::8888' }],
  };
  assert.deepEqual(admitPublicDestinationAddress('8.8.8.8', [], interfaces), {
    ok: false,
    reason: 'local_interface_address',
  });
  assert.deepEqual(admitPublicDestinationAddress('::ffff:8.8.8.8', [], interfaces), {
    ok: false,
    reason: 'local_interface_address',
  });
  assert.deepEqual(admitPublicDestinationAddress('2001:4860:4860::8888', [], interfaces), {
    ok: false,
    reason: 'non_public_address',
  });
  assert.deepEqual(
    admitPublicDestinationAddress('public.test', [{ address: '1.1.1.1', family: 4 }], interfaces),
    { ok: true, hostname: 'public.test', address: '1.1.1.1', family: 4 },
  );
  assert.deepEqual(
    admitPublicDestinationAddress(
      'public.test',
      [
        { address: '1.1.1.1', family: 4 },
        { address: '8.8.8.8', family: 4 },
      ],
      interfaces,
    ),
    { ok: false, reason: 'local_interface_address' },
  );
});
