import { expect, test } from 'vitest';
import { withRemoteDeviceAdmission } from './remote-host-input-policy.ts';

test('public-network requests cannot execute an APK on the daemon host', () => {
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
  expect(withRemoteDeviceAdmission(request, undefined)).toBeUndefined();
});
