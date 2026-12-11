import { expect, test } from 'vitest';
import { decodeStoredDeviceClaimResult } from './device-claim-record.ts';

const DEVICE_KEY = 'local:android:none:emulator-5554';

function legacyClaim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    deviceKey: DEVICE_KEY,
    device: { platform: 'android', id: 'emulator-5554', name: 'Pixel', kind: 'emulator' },
    session: 'work',
    workspace: '/worktrees/x',
    stateDir: '/state/x',
    ownerPid: 4242,
    ownerStartTime: 'start',
    ownerToken: 'token',
    createdAtMs: 1,
    updatedAtMs: 2,
    ...overrides,
  };
}

function v2Claim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...legacyClaim(),
    schemaVersion: 2,
    device: { family: 'android', id: 'emulator-5554', name: 'Pixel', kind: 'emulator' },
    ...overrides,
  };
}

function currentClaim(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...v2Claim(),
    schemaVersion: 3,
    claimOwnerKind: 'open-session',
    ...overrides,
  };
}

test('v1, v2, and v3 records decode to the process-owned claim with its process principal intact', () => {
  for (const raw of [legacyClaim(), v2Claim(), currentClaim()]) {
    const decoded = decodeStoredDeviceClaimResult(raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) throw new Error(`expected process-owned: ${decoded.error}`);
    expect(decoded.claim.schemaVersion).toBe(3);
    expect(decoded.claim.session).toBe('work');
    expect(decoded.claim.ownerPid).toBe(4242);
    expect(decoded.claim.ownerToken).toBe('token');
    expect(decoded.claim.transientCommand).toBeUndefined();
  }
});

// Released v1/v2 recorded a command-scoped claim and an open session *named* `transient:<command>`
// as the same record, so no stored field can say which one a legacy record was. Such a record
// still decodes — clearing, reconciliation, and stale settlement need its principal — but it
// states no kind, so a migrated record can never cover a command.
test('a migrated record normalizes to the current schema and states no claim kind', () => {
  for (const raw of [
    legacyClaim({ session: 'transient:install' }),
    v2Claim({ session: 'transient:install' }),
  ]) {
    const decoded = decodeStoredDeviceClaimResult(raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) throw new Error(`expected a decoded claim: ${decoded.error}`);
    expect(decoded.claim.schemaVersion).toBe(3);
    expect(decoded.claim.session).toBe('transient:install');
    expect(decoded.claim.claimOwnerKind).toBe('unstated');
    expect(decoded.claim.transientCommand).toBeUndefined();
  }
});

// A current record states its kind, and the kind fields have to agree. An open session may
// legitimately be named after a command; a malformed kind fails the record closed.
test('a current-version claim kind comes only from its stored fields', () => {
  const named = decodeStoredDeviceClaimResult(currentClaim({ session: 'transient:install' }));
  expect(named.ok).toBe(true);
  if (!named.ok) throw new Error(`expected a decoded claim: ${named.error}`);
  expect(named.claim.claimOwnerKind).toBe('open-session');
  expect(named.claim.transientCommand).toBeUndefined();

  const scoped = decodeStoredDeviceClaimResult(
    currentClaim({ claimOwnerKind: 'transient-command', transientCommand: 'install' }),
  );
  expect(scoped.ok).toBe(true);
  if (!scoped.ok) throw new Error(`expected a decoded claim: ${scoped.error}`);
  expect(scoped.claim.claimOwnerKind).toBe('transient-command');
  expect(scoped.claim.transientCommand).toBe('install');

  expect(decodeStoredDeviceClaimResult(currentClaim({ transientCommand: 'install' }))).toEqual({
    ok: false,
    error: 'non-transient claim must not specify transientCommand',
  });
  expect(
    decodeStoredDeviceClaimResult(
      currentClaim({ claimOwnerKind: 'transient-command', transientCommand: '' }),
    ),
  ).toEqual({
    ok: false,
    error: 'transient-command claim is missing transientCommand',
  });
  expect(decodeStoredDeviceClaimResult(currentClaim({ claimOwnerKind: 'bogus' }))).toEqual({
    ok: false,
    error: 'unsupported claimOwnerKind "bogus"',
  });
});

test('a record of an unknown schema version or mismatched key reports a concrete decode error', () => {
  // A future-schema record carrying a whole process principal is still not migrated into a claim.
  for (const schemaVersion of [0, 4, 5]) {
    const decoded = decodeStoredDeviceClaimResult(currentClaim({ schemaVersion }));
    expect(decoded).toEqual({
      ok: false,
      error: `unsupported claim schemaVersion ${schemaVersion} (supported: 1, 2, 3)`,
    });
  }
  expect(decodeStoredDeviceClaimResult(null)).toEqual({
    ok: false,
    error: 'claim record must be a JSON object',
  });
  expect(decodeStoredDeviceClaimResult([currentClaim()])).toEqual({
    ok: false,
    error: 'claim record must be a JSON object',
  });
  expect(
    decodeStoredDeviceClaimResult(currentClaim({ deviceKey: 'local:android:none:other' })),
  ).toEqual({
    ok: false,
    error:
      'claim deviceKey "local:android:none:other" does not match canonical key "local:android:none:emulator-5554"',
  });

  // Missing or empty location fields identify the exact offending field names.
  expect(decodeStoredDeviceClaimResult(currentClaim({ session: '', workspace: '' }))).toEqual({
    ok: false,
    error: 'claim record is missing required location field(s): session, workspace',
  });
  expect(decodeStoredDeviceClaimResult(currentClaim({ stateDir: undefined }))).toEqual({
    ok: false,
    error: 'claim record is missing required location field(s): stateDir',
  });

  // Invalid owner fields identify the exact offending field names.
  expect(decodeStoredDeviceClaimResult(currentClaim({ ownerPid: 0, ownerStartTime: 123 }))).toEqual(
    {
      ok: false,
      error: 'claim record has invalid owner field(s): ownerPid, ownerStartTime',
    },
  );
  expect(decodeStoredDeviceClaimResult(currentClaim({ ownerToken: '' }))).toEqual({
    ok: false,
    error: 'claim record has invalid owner field(s): ownerToken',
  });

  // Invalid timestamp fields identify the exact offending field names.
  expect(
    decodeStoredDeviceClaimResult(currentClaim({ createdAtMs: Number.NaN, abandonedAtMs: 'bad' })),
  ).toEqual({
    ok: false,
    error: 'claim record has invalid timestamp field(s): createdAtMs, abandonedAtMs',
  });

  // Invalid device objects, missing names, invalid identities, and unsupported legacy platforms.
  expect(decodeStoredDeviceClaimResult(currentClaim({ device: null }))).toEqual({
    ok: false,
    error: 'claim record is missing a valid device object or device name',
  });
  expect(
    decodeStoredDeviceClaimResult(
      currentClaim({
        device: { family: 'android', id: 'emulator-5554', name: '', kind: 'emulator' },
      }),
    ),
  ).toEqual({
    ok: false,
    error: 'claim record is missing a valid device object or device name',
  });
  expect(
    decodeStoredDeviceClaimResult(
      currentClaim({
        device: { family: 'apple', id: 'SIM-1', name: 'iPhone', kind: 'simulator' },
      }),
    ),
  ).toEqual({
    ok: false,
    error: 'claim record has an invalid device identity',
  });
  expect(decodeStoredDeviceClaimResult(legacyClaim({ device: null }))).toEqual({
    ok: false,
    error: 'claim record is missing a valid device object',
  });
  expect(
    decodeStoredDeviceClaimResult(
      legacyClaim({
        device: { platform: 'android', id: 'emulator-5554', name: '', kind: 'emulator' },
      }),
    ),
  ).toEqual({
    ok: false,
    error: 'claim record is missing a valid device name',
  });
  expect(
    decodeStoredDeviceClaimResult(
      legacyClaim({
        device: { platform: 'windows', id: 'win-1', name: 'Win', kind: 'device' },
      }),
    ),
  ).toEqual({
    ok: false,
    error: 'unsupported legacy device platform "windows"',
  });
  expect(
    decodeStoredDeviceClaimResult(
      legacyClaim({
        device: { platform: 'android', id: 'emulator-5554', name: 'Pixel', kind: 'bogus' },
      }),
    ),
  ).toEqual({
    ok: false,
    error: 'claim record has an invalid legacy device identity',
  });
});
