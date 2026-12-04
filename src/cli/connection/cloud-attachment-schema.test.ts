import { expect, test } from 'vitest';
import { exposesAttachmentCredential, parseCloudAttachment } from './cloud-attachment-schema.ts';

const daemon = {
  kind: 'agent-device-daemon',
  daemonBaseUrl: 'https://daemon.example/device',
  daemonAuthToken: 'scoped-daemon-token',
};

test('a daemon attachment without the leasing field parses with no leasing', () => {
  const parsed = parseCloudAttachment(daemon);
  expect(parsed).toEqual(daemon);
  expect(parsed).not.toHaveProperty('leasing');
});

test('a daemon attachment that names a proxy front keeps the leasing field', () => {
  expect(parseCloudAttachment({ ...daemon, leasing: 'proxy-front' })).toEqual({
    ...daemon,
    leasing: 'proxy-front',
  });
});

test('a daemon attachment with an unknown leasing value is refused', () => {
  expect(parseCloudAttachment({ ...daemon, leasing: 'everything' })).toBeUndefined();
  expect(parseCloudAttachment({ ...daemon, leasing: '' })).toBeUndefined();
});

test('a daemon attachment keeps the device target it names', () => {
  expect(parseCloudAttachment({ ...daemon, target: 'tv' })).toEqual({ ...daemon, target: 'tv' });
  expect(parseCloudAttachment({ ...daemon, target: 'mobile' })).toEqual({
    ...daemon,
    target: 'mobile',
  });
});

test.each(['phone', '', 'TV', 1])('a daemon attachment with target %o is refused', (target) => {
  expect(parseCloudAttachment({ ...daemon, target })).toBeUndefined();
});

const plugin = {
  kind: 'plugin',
  plugin: '@fixture/provider',
  token: 'scoped-lease-token',
  expiresAt: '2030-01-01T00:00:00.000Z',
  proxyPath: '/v1/sessions/session-1/adb',
  data: { target: 'tv', nested: { ports: [1, 2], on: true, none: null } },
};

test('a plugin attachment keeps its package, expiry, route and opaque data', () => {
  expect(parseCloudAttachment(plugin)).toEqual(plugin);
  expect(parseCloudAttachment(plugin, 'plugin')).toEqual(plugin);
});

test('a plugin attachment parses without a proxy path', () => {
  const { proxyPath: _omitted, ...direct } = plugin;
  expect(parseCloudAttachment(direct)).toEqual(direct);
});

test.each([
  { plugin: 'Fixture' },
  { plugin: '@x/y@1' },
  { plugin: './local' },
  { plugin: '~fixture' },
  { expiresAt: undefined },
  { expiresAt: 'tomorrow' },
  { token: ' ' },
  { data: undefined },
  { data: 'text' },
  { data: ['list'] },
  { data: { value: Number.POSITIVE_INFINITY } },
  { data: { blob: 'x'.repeat(64 * 1024) } },
])('a plugin attachment with %o is refused', (invalid) => {
  expect(parseCloudAttachment({ ...plugin, ...invalid })).toBeUndefined();
});

test('an attachment whose kind differs from the answer transport is refused', () => {
  expect(parseCloudAttachment(plugin, 'agent-device-daemon')).toBeUndefined();
  expect(parseCloudAttachment(daemon, 'plugin')).toBeUndefined();
});

test('a credential is refused in a data key as well as in a data value', () => {
  const credential = 'fixture-account-credential';
  const withData = (data: Record<string, unknown>) => parseCloudAttachment({ ...plugin, data })!;
  expect(exposesAttachmentCredential(withData(plugin.data), [credential])).toBe(false);
  expect(exposesAttachmentCredential(withData({ [credential]: 1 }), [credential])).toBe(true);
  expect(exposesAttachmentCredential(withData({ n: { v: credential } }), [credential])).toBe(true);
});
