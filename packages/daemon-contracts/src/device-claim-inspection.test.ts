import assert from 'node:assert/strict';
import { test } from 'vitest';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { DeviceClaim } from './device-claim-record.ts';
import { abandonedDeviceClaimRecovery } from './device-claim-inspection.ts';

function recovery(device: Partial<DeviceClaim['device']>, stateDir = '/state'): string {
  return abandonedDeviceClaimRecovery(
    {
      device: { name: 'Device', kind: 'device', ...device } as DeviceClaim['device'],
      stateDir,
    },
    shellQuoteIfNeeded,
  );
}

test('reopens a device by the selector its platform accepts', () => {
  assert.match(
    recovery({ family: 'apple', appleOs: 'ios', id: 'UDID-1' }),
    /open <app> --platform ios --udid UDID-1 --session release-device --state-dir \/state && agent-device close --session release-device --state-dir \/state\./,
  );
  assert.match(
    recovery({ family: 'vega', id: 'emulator-5554' }),
    /open <app> --platform vega --serial emulator-5554 /,
  );
});

test.each([
  ['a macOS app', { family: 'apple', appleOs: 'macos', id: 'host:app:com.example.editor' }],
  ['a macOS host', { family: 'apple', appleOs: 'macos', id: 'host' }],
  ['a web session', { family: 'web', id: 'web:session:checkout' }],
  ['a Linux desktop', { family: 'linux', id: 'local' }],
] as const)('offers only a daemon stop for %s', (_label, device) => {
  const text = recovery(device);
  assert.match(text, /agent-device daemon stop --state-dir \/state,/);
  assert.doesNotMatch(text, /agent-device open/);
});

test('quotes a state directory with spaces', () => {
  assert.match(
    recovery({ family: 'android', id: 'emulator-5554' }, '/my state'),
    /daemon stop --state-dir '\/my state',/,
  );
});
