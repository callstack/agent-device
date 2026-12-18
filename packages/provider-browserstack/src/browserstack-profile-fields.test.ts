import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  rejectRefusedProviderProfileFields,
  type ProviderProfileField,
} from '@agent-device/contracts/provider-profile-fields';
import { AppError } from '@agent-device/kernel/errors';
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
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'INVALID_ARGS' &&
      error.details?.provider === 'browserstack' &&
      JSON.stringify(error.details?.flags) === '["--provider-egress-hosts"]',
  );
});
