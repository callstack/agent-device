import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  rejectRefusedProviderProfileFields,
  type ProviderProfileField,
} from '@agent-device/contracts/provider-profile-fields';
import { BROWSERSTACK_PROFILE_FIELDS } from './profile-fields.ts';
import { BROWSERSTACK_DEVICE_FEATURE_SPECS } from './browserstack-device-features.ts';

// Fields a hub reads directly while building its session, outside the device-feature table.
const HUB_SESSION_FIELDS: readonly ProviderProfileField[] = [
  'providerApp',
  'providerOsVersion',
  'providerProject',
  'providerBuild',
  'providerSessionName',
];

// A consumed device feature with no capability row would be accepted and then dropped at the hub.
test('BrowserStack consumes exactly the fields its capability builder reads', () => {
  assert.deepEqual(
    (Object.keys(BROWSERSTACK_PROFILE_FIELDS.fields) as ProviderProfileField[])
      .filter((field) => BROWSERSTACK_PROFILE_FIELDS.fields[field] === 'consumed')
      .sort(),
    [...HUB_SESSION_FIELDS, ...BROWSERSTACK_DEVICE_FEATURE_SPECS.map((spec) => spec.field)].sort(),
  );
});

// Egress routing rides a Limrun destination tunnel; a hub has no route to the daemon host.
test('BrowserStack refuses --provider-egress-hosts with the flag named', () => {
  assert.throws(
    () =>
      rejectRefusedProviderProfileFields(
        { providerEgressHosts: 'api.example.com' },
        BROWSERSTACK_PROFILE_FIELDS,
      ),
    (error: unknown) => {
      const refused = error as { code?: unknown; details?: Record<string, unknown> };
      return (
        refused.code === 'INVALID_ARGS' &&
        refused.details?.provider === 'browserstack' &&
        JSON.stringify(refused.details?.flags) === '["--provider-egress-hosts"]'
      );
    },
  );
});
