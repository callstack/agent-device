import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createAgentDeviceClient } from '../index.ts';
import { createClientTransport } from '@agent-device/test-kit';

test.each([undefined, { press: 'bounded-geometry' }, { press: 'unknown' }])(
  'the SDK preserves only recognized daemon target-readiness claims: %j',
  async (targetReadiness) => {
    const setup = createClientTransport(() => ({
      ok: true,
      data: {
        device: {
          platform: 'android',
          id: 'emulator-5554',
          name: 'Pixel',
          target: 'mobile',
          kind: 'emulator',
          booted: true,
        },
        availableCommands: ['press'],
        targetReadiness,
      },
    }));
    const client = createAgentDeviceClient(setup.config, { transport: setup.transport });
    const result = await client.devices.capabilities();
    assert.deepEqual(
      result.targetReadiness,
      targetReadiness?.press === 'bounded-geometry' ? { press: 'bounded-geometry' } : undefined,
    );
  },
);

// #2685: the two `clipboard` legs ride independent routes on Android, so the SDK keeps the
// daemon's per-leg projection verbatim and never invents a leg the daemon did not name.
test.each([undefined, { read: true, write: false }, { read: false, write: false }])(
  'the SDK preserves the daemon clipboard-leg projection: %j',
  async (clipboardActions) => {
    const setup = createClientTransport(() => ({
      ok: true,
      data: {
        device: {
          platform: 'android',
          id: 'emulator-5554',
          name: 'Pixel',
          target: 'mobile',
          kind: 'emulator',
          booted: true,
        },
        availableCommands: ['clipboard'],
        clipboardActions,
      },
    }));
    const client = createAgentDeviceClient(setup.config, { transport: setup.transport });
    const result = await client.devices.capabilities();
    assert.deepEqual(result.clipboardActions, clipboardActions);
  },
);
