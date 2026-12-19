import { expect, test } from 'vitest';
import type { ProviderProfileField } from '@agent-device/contracts/provider-profile-fields';
import {
  PROVIDER_PROFILE_FIELD_FLAG_ALIASES,
  PROVIDER_PROFILE_FIELD_FLAGS,
} from '@agent-device/contracts/remote';
import { PROVIDER_PROFILE_FLAG_KEYS } from '../flag-groups.ts';
import {
  getFlagDefinition,
  getFlagDefinitions,
  getFlagDefinitionsForKey,
} from '../flag-registry.ts';

test('the standalone CLI group and registry preserve provider profile contract order', () => {
  const keys = Object.keys(PROVIDER_PROFILE_FIELD_FLAGS);
  expect(PROVIDER_PROFILE_FLAG_KEYS).toEqual(keys);
  const registered = getFlagDefinitions().filter(({ key }) => keys.includes(key));
  expect(registered.map(({ key }) => key)).toEqual(keys);
});

// Refusals and BrowserStack feature errors name flags from this map, so each must be the CLI's
// canonical spelling of that field.
test('every provider profile field flag is the canonical CLI flag for its field', () => {
  for (const [field, flag] of Object.entries(PROVIDER_PROFILE_FIELD_FLAGS) as Array<
    [ProviderProfileField, string]
  >) {
    expect(getFlagDefinitionsForKey(field)[0]?.names[0], field).toBe(flag);
  }
});

test('every provider profile field lists the aliases the CLI accepts for it', () => {
  for (const field of Object.keys(PROVIDER_PROFILE_FIELD_FLAGS) as ProviderProfileField[]) {
    expect(PROVIDER_PROFILE_FIELD_FLAG_ALIASES[field] ?? [], field).toEqual(
      getFlagDefinitionsForKey(field)[0]?.names.slice(1),
    );
  }
});

test('profile flags exclude project config and recording and resolve every spelling', () => {
  for (const field of Object.keys(PROVIDER_PROFILE_FIELD_FLAGS) as ProviderProfileField[]) {
    const definitions = getFlagDefinitionsForKey(field);
    expect(definitions, field).toHaveLength(1);
    const definition = definitions[0]!;
    expect(definition, field).toMatchObject({ recorded: false, projectConfig: false });
    expect(definition.usageLabel?.split(' ')[0], field).toBe(definition.names[0]);
    for (const name of definition.names) {
      expect(getFlagDefinition(name), name).toBe(definition);
    }
  }
});
