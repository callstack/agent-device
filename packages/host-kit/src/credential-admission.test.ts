import { expect, test } from 'vitest';
import { admitCredentialDestination } from './credential-admission.ts';

test.each([
  'http://login:password@unsafe.example.test:7777/path?token=secret',
  'http://unsafe.example.test:7777/another-path',
])('refuses an insecure destination and reports only the origin (%s)', (url) => {
  expect(() => admitCredentialDestination(url, {})).toThrow(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      message: 'Refusing to send a credential in cleartext to http://unsafe.example.test:7777.',
      details: expect.objectContaining({
        reason: 'insecure_credential_transport',
        origin: 'http://unsafe.example.test:7777',
      }),
    }),
  );
});

test.each([
  ['https://secure.example.test', {}],
  ['http://127.0.0.1:4310', {}],
  ['http://override.example.test', { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' }],
])('admits %s with the sending host environment', (url, env) => {
  expect(() => admitCredentialDestination(url, env)).not.toThrow();
});
