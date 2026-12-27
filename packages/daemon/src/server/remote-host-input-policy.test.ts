import {
  assertHostRequest,
  withLocalSocket,
  withUnavailableLocalSocket,
} from '../core/daemon-policy.ts';
import { expect, test } from 'vitest';
import { restrictRemoteHostInputs, withRemoteDeviceAdmission } from './remote-host-input-policy.ts';

test('public-network requests cannot execute an APK on the daemon host', async () => {
  const device = { platform: 'android', kind: 'simulator', id: 'apksim:lab', name: 'lab' } as const;
  const request = { command: 'open', positionals: [], token: 'test', session: 'demo' };
  const admit = withRemoteDeviceAdmission(
    { ...request, internal: { publicNetworkOnly: true } },
    undefined,
  );
  expect(() => admit?.(device)).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({ reason: 'REMOTE_HOST_INPUT_DENIED' }),
    }),
  );
  expect(() => admit?.({ ...device, kind: 'emulator' })).not.toThrow();
  expect(() => withRemoteDeviceAdmission(request, undefined)?.(device)).toThrow();
  await withLocalSocket(async () => {
    expect(withRemoteDeviceAdmission(request, undefined)).toBeUndefined();
    expect(() =>
      assertHostRequest({
        ...request,
        command: 'lease_allocate',
        meta: { deviceKey: 'android:mobile:apksim:lab' },
      }),
    ).toThrow();
    expect(() =>
      assertHostRequest({
        ...request,
        command: 'lease_allocate',
        meta: {
          devicePin: { selector: { serial: device.id }, source: { kind: 'explicit', path: 'pin' } },
        },
      }),
    ).toThrow();
    expect(() =>
      withRemoteDeviceAdmission({ ...request, meta: { leaseId: 'held' } }, undefined)?.(device),
    ).toThrow();
  });
});

test.each(['path-too-long', 'bind-failed'] as const)(
  'reports why APKSim is unavailable over TCP (%s)',
  async (failure) => {
    await withUnavailableLocalSocket(failure, async () => {
      expect(() =>
        assertHostRequest({
          command: 'devices',
          positionals: [],
          session: 'test',
          token: 'test',
          flags: { serial: 'apksim:demo' },
        }),
      ).toThrow(
        expect.objectContaining({
          details: expect.objectContaining({
            localSocketFailure: failure,
            hint: expect.stringContaining('--state-dir'),
          }),
        }),
      );
    });
  },
);

test('remote debug_crashes admits clientArtifactPaths.outDir without flags.out and still rejects flags.out', () => {
  const admitted = restrictRemoteHostInputs({
    command: 'debug_crashes',
    positionals: [],
    session: 'ios-remote',
    token: 'test',
    meta: { cwd: '/client', clientArtifactPaths: { outDir: '/client/crashes' } },
    internal: { publicNetworkOnly: true },
  });
  expect(admitted.meta?.clientArtifactPaths?.outDir).toBe('/client/crashes');
  expect(admitted.meta?.cwd).toBeUndefined();
  expect(admitted.flags?.out).toBeUndefined();

  expect(() =>
    restrictRemoteHostInputs({
      command: 'debug_crashes',
      positionals: [],
      session: 'ios-remote',
      token: 'test',
      flags: { out: '/tmp/agent-device-debug-crashes-1' },
      meta: { clientArtifactPaths: { outDir: '/client/crashes' } },
      internal: { publicNetworkOnly: true },
    }),
  ).toThrow(
    expect.objectContaining({
      details: expect.objectContaining({
        reason: 'REMOTE_HOST_INPUT_DENIED',
        field: 'out',
      }),
    }),
  );
});
