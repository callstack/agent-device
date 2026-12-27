import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { test } from 'vitest';
import { mkdtempForTestSync, publishDaemonRegistration } from '@agent-device/test-kit';
import { hostAppDevice, type DeviceInfo } from '@agent-device/kernel/device';
import {
  buildDeviceClaimConflictError,
  buildDeviceClaimInspectionCommand,
} from '../device-claim-conflict.ts';
import {
  INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE,
  type DeviceClaim,
  type InspectedDeviceClaim,
} from '@agent-device/daemon-contracts/device-claims';

const device: DeviceInfo = {
  platform: 'android',
  id: 'emulator-5554',
  name: 'Pixel',
  kind: 'emulator',
};

function conflict(classification: InspectedDeviceClaim['classification']): InspectedDeviceClaim {
  return {
    fileName: 'claim.json',
    deviceKey: 'local:android:none:emulator-5554',
    classification,
    claim: {
      schemaVersion: 3,
      claimOwnerKind: 'open-session',
      deviceKey: 'local:android:none:emulator-5554',
      device: { family: 'android', id: device.id, name: device.name, kind: device.kind },
      session: 'checkout',
      workspace: '/worktrees/checkout',
      stateDir: '/state/checkout',
      ownerPid: 4242,
      ownerStartTime: 'start',
      ownerToken: 'token',
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  };
}

test.each(['owner-process-dead', 'owner-process-reused', 'owner-state-dir-gone'] as const)(
  'builds an exact --stale recovery command for %s',
  (classification) => {
    assert.equal(
      buildDeviceClaimInspectionCommand(device, conflict(classification)),
      'agent-device device status --platform android --serial emulator-5554 --stale',
    );
  },
);

test('routes conflict presentation through the canonical error response shape', () => {
  const response = buildDeviceClaimConflictError(device, conflict('live'), () => true);
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.equal(response.error.retriable, false);
  assert.equal(
    response.error.hint,
    'Inspect the owner with: agent-device device status --platform android --serial emulator-5554',
  );
  assert.deepEqual(response.error.details?.recovery, {
    command: 'agent-device device status --platform android --serial emulator-5554',
  });
});

test('routes a provably dead owner to the exact stale release command', () => {
  const response = buildDeviceClaimConflictError(
    device,
    conflict('owner-process-dead'),
    () => true,
  );
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.deepEqual(response.error.details?.recovery, {
    command: 'agent-device device release --platform android --serial emulator-5554 --stale',
  });
  assert.match(String(response.error.hint), /settle its resources and release the claim with:/);
});

test('an app device refused by its host claim names the host as the device in the way', () => {
  const mac: DeviceInfo = {
    platform: 'apple',
    appleOs: 'macos',
    id: 'host-mac',
    name: 'Host Mac',
    kind: 'device',
  };
  const held = conflict('live');
  const hostClaim: InspectedDeviceClaim = {
    ...held,
    deviceKey: 'local:apple:macos:host-mac',
    claim: {
      ...held.claim!,
      deviceKey: 'local:apple:macos:host-mac',
      device: { family: 'apple', appleOs: 'macos', id: mac.id, name: mac.name, kind: mac.kind },
    },
  };
  const response = buildDeviceClaimConflictError(
    hostAppDevice(mac, 'com.apple.TextEdit'),
    hostClaim,
    () => true,
  );
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.match(response.error.message, /^macos device host-mac is owned by session "checkout"/);
  assert.deepEqual(response.error.details?.recovery, {
    command: 'agent-device device status --platform macos --udid host-mac',
  });
});

test('inconsistent claim conflict surfaces file path, decode error, and manual recovery note', () => {
  const hashFile = `${crypto.createHash('sha256').update('local:android:none:emulator-5554').digest('hex')}.json`;
  const filePath = `/tmp/claims/${hashFile}`;
  const decodeError = 'unsupported claim schemaVersion 4 (supported: 1, 2, 3)';
  const response = buildDeviceClaimConflictError(
    device,
    {
      fileName: hashFile,
      filePath,
      classification: 'inconsistent',
      error: decodeError,
    },
    () => true,
  );
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.equal(response.error.details?.filePath, filePath);
  assert.equal(response.error.details?.decodeError, decodeError);
  assert.equal(response.error.details?.manualRecovery, INCONSISTENT_DEVICE_CLAIM_RECOVERY_NOTE);
  assert.deepEqual(response.error.details?.recovery, {
    command: 'agent-device device status --platform android --serial emulator-5554',
  });
  assert.ok(String(response.error.hint).includes(filePath));
  assert.match(String(response.error.hint), /unsupported claim schemaVersion 4/);
  assert.match(String(response.error.hint), /No supported automatic repair/);
});

test('unattributed undecodable file outside the device canonical hash routes to unscoped device status', () => {
  const mac: DeviceInfo = {
    platform: 'apple',
    appleOs: 'macos',
    id: 'host-mac',
    name: 'Host Mac',
    kind: 'device',
  };
  const appHashFile = `${crypto.createHash('sha256').update('local:apple:macos:host-mac:app:com.example.one').digest('hex')}.json`;
  const response = buildDeviceClaimConflictError(
    mac,
    {
      fileName: appHashFile,
      filePath: `/tmp/claims/${appHashFile}`,
      classification: 'inconsistent',
      error: 'SyntaxError: Unexpected end of JSON input',
    },
    () => true,
  );
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.deepEqual(response.error.details?.recovery, {
    command: 'agent-device device status',
  });
  assert.match(
    String(response.error.hint),
    /Inspect the claim record with `agent-device device status`\./,
  );
});

test('unreadable unknown claim conflict surfaces path and read error without manualRecovery note', () => {
  const filePath = '/tmp/claims';
  const readError = 'Error: EACCES: permission denied, scandir /tmp/claims';
  const response = buildDeviceClaimConflictError(
    device,
    {
      fileName: 'claims',
      filePath,
      classification: 'unknown',
      error: readError,
    },
    () => true,
  );
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.equal(response.error.details?.filePath, filePath);
  assert.equal(response.error.details?.decodeError, readError);
  assert.equal(response.error.details?.manualRecovery, undefined);
  assert.deepEqual(response.error.details?.recovery, {
    command: 'agent-device device status',
  });
  assert.ok(String(response.error.hint).includes('`agent-device device status`.'));
  assert.ok(String(response.error.hint).includes(filePath));
  assert.ok(String(response.error.hint).includes(readError));
});

function abandonedConflict(overrides: Partial<DeviceClaim> = {}): InspectedDeviceClaim {
  const entry = conflict('abandoned');
  const stateDir = path.join(mkdtempForTestSync('agent-device-claim-conflict-'), 'state dir');
  publishDaemonRegistration(stateDir, { pid: 4242, startTime: 'start' });
  return { ...entry, claim: { ...entry.claim!, stateDir, unleasedLocal: true, ...overrides } };
}

test.each([
  [
    'an Android device',
    { family: 'android', id: 'emulator-5554' },
    '--platform android --serial emulator-5554 ',
  ],
  [
    'an iOS simulator',
    { family: 'apple', appleOs: 'ios', id: 'SIM-1' },
    '--platform apple --udid SIM-1 ',
  ],
  [
    'a Mac',
    { family: 'apple', appleOs: 'macos', id: 'host-macos-local' },
    '--platform apple --udid host-macos-local ',
  ],
  [
    'a web session',
    { family: 'web', id: 'agent-browser:session:checkout' },
    '--platform web --session-lock reject ',
  ],
] as const)('an abandoned claim of %s names the close that releases it', (_label, target, flag) => {
  const abandoned = abandonedConflict({ device: { name: 'x', kind: 'device', ...target } });
  const visible = buildDeviceClaimConflictError(device, abandoned, () => true);
  const hidden = buildDeviceClaimConflictError(device, abandoned, () => false);
  assert.ok(!visible.ok && !hidden.ok);
  const command = `agent-device close ${flag}--session checkout --state-dir '${abandoned.claim!.stateDir}'`;
  assert.deepEqual(visible.error.details?.recovery, { command });
  assert.equal(
    visible.error.hint,
    `Release the claim with: ${command} (this also ends a session of that name on this device)`,
  );
  assert.doesNotMatch(visible.error.message, /owned by/);
  assert.doesNotMatch(JSON.stringify(hidden.error), /state dir|agent-device close/);
});

test.each([
  ['a leased caller took', { unleasedLocal: undefined }],
  ['an unregistered daemon holds', { stateDir: '/state/unregistered' }],
] as const)('an abandoned claim %s names no close', (_label, overrides) => {
  const response = buildDeviceClaimConflictError(device, abandonedConflict(overrides), () => true);
  assert.ok(!response.ok);
  assert.match(String(response.error.hint), /^Inspect the owner with: agent-device device status/);
});
