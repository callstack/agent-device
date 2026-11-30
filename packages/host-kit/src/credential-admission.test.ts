import { expect, test } from 'vitest';
import { admitCredentialDestination } from './credential-admission.ts';

test('refuses non-loopback HTTP before a credential can be sent', () => {
  const url = 'http://user:hunter2@fleet.example.test:7777/private?token=secret';

  expect(() => admitCredentialDestination(url, {})).toThrowError(
    expect.objectContaining({
      code: 'INVALID_ARGS',
      details: expect.objectContaining({
        reason: 'insecure_credential_transport',
        origin: 'http://fleet.example.test:7777',
      }),
    }),
  );
});

test.each([
  ['HTTPS', 'https://fleet.example.test', {}],
  ['loopback HTTP', 'http://127.0.0.1:4310', {}],
  [
    'operator override',
    'http://fleet.example.test',
    { AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: '1' },
  ],
] as const)('admits %s', (_label, url, env) => {
  expect(() => admitCredentialDestination(url, env)).not.toThrow();
});
