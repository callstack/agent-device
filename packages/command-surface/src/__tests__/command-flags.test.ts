import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { InternalRequestOptions } from '@agent-device/contracts/command';
import { PROVIDER_PROFILE_FIELD_FLAGS } from '@agent-device/contracts/remote';
import { COMMON_COMMAND_SUPPORTED_FLAG_KEYS } from '@agent-device/command-registry/flag-groups';
import { getFlagDefinition } from '@agent-device/command-registry/flag-registry';
import { getSchemaOnlyCliCommandSchema } from '../schema/command-overrides.ts';
import { findCommandMetadata } from '../command-metadata.ts';
import { buildRequestFlags, readMetadataCommandFlags } from '../command-flags.ts';
import { openCommandFacet } from '../management/app.ts';

test('readMetadataCommandFlags projects CLI-backed command fields and skips positionals', () => {
  const metadata = findCommandMetadata('scroll');
  assert.ok(metadata);

  const flags = readMetadataCommandFlags(metadata, {
    direction: 'down',
    amount: 0.4,
    pixels: 200,
    durationMs: 50,
  } as InternalRequestOptions);

  assert.deepEqual(flags, {
    pixels: 200,
    durationMs: 50,
  });
});

test.for(['scroll', 'swipe'] as const)(
  '%s passes postGestureStabilization through as a plain boolean flag',
  (command) => {
    const metadata = findCommandMetadata(command);
    assert.ok(metadata);
    const options = { postGestureStabilization: false } as InternalRequestOptions;

    const metadataFlags = readMetadataCommandFlags(metadata, options);

    assert.deepEqual(metadataFlags, { postGestureStabilization: false });
    assert.equal(buildRequestFlags(options, metadataFlags).postGestureStabilization, false);
  },
);

test('a request that does not set postGestureStabilization leaves the daemon default alone', () => {
  const metadata = findCommandMetadata('scroll');
  assert.ok(metadata);
  const options = {} as InternalRequestOptions;

  const requestFlags = buildRequestFlags(options, readMetadataCommandFlags(metadata, options));

  assert.equal(Object.hasOwn(requestFlags, 'postGestureStabilization'), false);
});

test('a command that does not declare postGestureStabilization ignores it', () => {
  const metadata = findCommandMetadata('press');
  assert.ok(metadata);

  const flags = readMetadataCommandFlags(metadata, {
    postGestureStabilization: false,
  } as InternalRequestOptions);

  assert.deepEqual(flags, {});
});

test('structured alert input carries its button label into the request flags', () => {
  const metadata = findCommandMetadata('alert');
  assert.ok(metadata);
  const options = { action: 'accept', label: 'Don’t Allow' } as InternalRequestOptions;

  assert.equal(readMetadataCommandFlags(metadata, options).label, 'Don’t Allow');
});

test('common and connect flags preserve provider profile order and request values', () => {
  const keys = Object.keys(PROVIDER_PROFILE_FIELD_FLAGS);
  const connect = getSchemaOnlyCliCommandSchema('connect');
  assert.ok(connect?.allowedFlags);
  for (const flags of [COMMON_COMMAND_SUPPORTED_FLAG_KEYS, connect.allowedFlags]) {
    assert.deepEqual(
      flags.filter((key) => keys.includes(key)),
      keys,
    );
  }

  const profile: Record<string, unknown> = {};
  for (const [key, name] of Object.entries(PROVIDER_PROFILE_FIELD_FLAGS)) {
    const flag = getFlagDefinition(name);
    assert.ok(flag);
    profile[key] = flag.type === 'boolean' ? false : (flag.enumValues?.[0] ?? key);
  }
  const flags = buildRequestFlags({ ...profile, daemonAuthToken: 'private' }, undefined);
  assert.deepEqual(flags, profile);
  assert.deepEqual(Object.keys(flags), keys);
  assert.deepEqual(buildRequestFlags({}, undefined), {});
});

test('a sparse provider profile keeps explicit false and omits unset fields', () => {
  const flags = buildRequestFlags(
    { providerApp: 'app', providerNetworkLogs: false, awsRegion: undefined },
    undefined,
  );
  assert.deepEqual(flags, { providerApp: 'app', providerNetworkLogs: false });
});

test('open projects only an explicit boolean voice opt-in', () => {
  for (const voice of [true, false, 'false', 1, {}]) {
    const expected = voice === true ? true : undefined;
    // @ts-expect-error Untyped callers can pass truthy non-booleans.
    const options: InternalRequestOptions = { voice };
    assert.equal(buildRequestFlags(options, undefined).voice, expected);
    const input = openCommandFacet.cliReader(['Demo'], {
      json: false,
      help: false,
      version: false,
      voice: options.voice,
    });
    assert.equal(input.voice, expected);
  }
});
