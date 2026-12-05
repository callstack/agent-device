import { test } from 'vitest';
import assert from 'node:assert/strict';
import { getFlagDefinitions } from '@agent-device/command-registry/flag-registry';
import type { FlagKey } from '@agent-device/command-registry/flag-types';
import {
  type CliCommandName,
  INTERNAL_COMMANDS,
  isKnownCliCommandName,
  listCliCommandNames,
  SPECIAL_CLI_COMMANDS,
} from '@agent-device/command-registry/catalog';
import { listRuntimeFactCommands } from '@agent-device/command-registry/registry';
import { getCliCommandSchema } from './command-schema.ts';

test('every public runtime-fact command has a parser schema entry', () => {
  const schemaCommands = new Set<string>(listCliCommandNames());
  for (const command of listRuntimeFactCommands()) {
    assert.equal(schemaCommands.has(command), true, `Missing schema for command: ${command}`);
  }
});

test('every CLI command has a derived or local parser schema entry', () => {
  for (const command of listCliCommandNames()) {
    assert.doesNotThrow(
      () => getCliCommandSchema(command),
      `Missing schema for command: ${command}`,
    );
  }
});

test('known CLI command predicate covers catalog, help, and internal commands', () => {
  for (const command of listCliCommandNames()) {
    assert.equal(isKnownCliCommandName(command), true, `Missing CLI command: ${command}`);
  }
  for (const command of Object.values(SPECIAL_CLI_COMMANDS)) {
    assert.equal(isKnownCliCommandName(command), true, `Missing special command: ${command}`);
  }
  for (const command of Object.values(INTERNAL_COMMANDS)) {
    assert.equal(isKnownCliCommandName(command), true, `Missing internal command: ${command}`);
  }
  assert.equal(isKnownCliCommandName('tap'), false);
  assert.equal(isKnownCliCommandName('not-a-command'), false);
});

function schemaFlagReferences(command: CliCommandName) {
  const schema = getCliCommandSchema(command);
  const accepted = new Set<FlagKey>([
    ...(schema.allowedFlags ?? []),
    ...(schema.supportedFlags ?? []),
  ]);
  const named = {
    allowedFlags: schema.allowedFlags ?? [],
    supportedFlags: schema.supportedFlags ?? [],
    usageFlags: schema.usageFlags ?? [],
    explicitOnlyFlags: schema.explicitOnlyFlags ?? [],
    flagsByAction: Object.values(schema.flagsByAction ?? {}).flat(),
    flagDescriptionOverrides: Object.keys(schema.flagDescriptionOverrides ?? {}) as FlagKey[],
  };
  return { accepted, named };
}

test('every flag key a command schema names has a flag definition', () => {
  const defined = new Set<FlagKey>(getFlagDefinitions().map((definition) => definition.key));
  const undefinedKeys: string[] = [];
  for (const command of listCliCommandNames()) {
    for (const [field, keys] of Object.entries(schemaFlagReferences(command).named)) {
      for (const key of keys) {
        if (!defined.has(key)) undefinedKeys.push(`${command}.${field}: ${key}`);
      }
    }
  }
  assert.deepEqual(undefinedKeys, []);
});

test('every flag a command schema scopes or documents is a flag the command accepts', () => {
  const unaccepted: string[] = [];
  for (const command of listCliCommandNames()) {
    const { accepted, named } = schemaFlagReferences(command);
    for (const field of ['usageFlags', 'flagsByAction', 'flagDescriptionOverrides'] as const) {
      for (const key of named[field]) {
        if (!accepted.has(key)) unaccepted.push(`${command}.${field}: ${key}`);
      }
    }
  }
  assert.deepEqual(unaccepted, []);
});
