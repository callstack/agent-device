import { expect, test } from 'vitest';
import { PROVIDER_INVENTORY_REASONS } from '@agent-device/contracts/device';
import { NO_PLUGIN_CREDENTIALS } from '@agent-device/contracts/plugin-inventory';
import {
  enrichProviderCatalogError,
  providerRuntimeAdmissionError,
} from './provider-runtime-admission.ts';

test('catalog error enrichment looks up the dormant provider by its canonical name', () => {
  const error = enrichProviderCatalogError(
    {
      code: 'DEVICE_NOT_FOUND',
      message: 'Allocate a lease first.',
      details: {
        reason: PROVIDER_INVENTORY_REASONS.instanceUnallocated.reason,
        leaseProvider: ' limrun ',
      },
    },
    [],
    [
      {
        state: 'dormant',
        source: 'embedder',
        provider: 'limrun',
        credentials: NO_PLUGIN_CREDENTIALS,
        dormant: {
          reason: 'missing_provider_credentials',
          message: 'Limrun credentials are missing.',
          hint: 'Set LIMRUN_API_KEY.',
        },
      },
    ],
  );

  expect(error).toMatchObject({
    code: 'INVALID_ARGS',
    details: { provider: 'limrun', reason: 'missing_provider_credentials' },
    hint: 'Set LIMRUN_API_KEY.',
  });
});

test.each(['allocation', 'catalog'] as const)(
  'refuses a build-only provider by its own reason on the %s route',
  (route) => {
    const inventory = [
      {
        state: 'active',
        source: 'store',
        provider: 'example-builds',
        credentials: NO_PLUGIN_CREDENTIALS,
        buildsOnly: true,
      },
    ] as const;
    expect(providerRuntimeAdmissionError('example-builds', route, [], inventory)).toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
      details: {
        reason: 'provider-builds-only',
        hint: expect.stringContaining('agent-device build --builder example-builds'),
      },
    });
  },
);
