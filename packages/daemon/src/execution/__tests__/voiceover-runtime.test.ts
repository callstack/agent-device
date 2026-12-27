import { expect, test, vi } from 'vitest';
import {
  localRuntimeOwner,
  narrowDeviceBinding,
  type DeviceBinding,
  type RuntimeFacts,
} from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import { deviceShape } from '@agent-device/kernel/device';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { makeIosAppSession } from '../../__tests__/support/session-factories.ts';
import type { BindDeviceRuntime } from '../../core/request-runtime-binding.ts';
import { prepareVoiceOver } from '../voiceover-runtime.ts';

function prepare(positionals: string[] = []) {
  const session = makeIosAppSession('voiceover');
  const voiceOver = vi.fn<PlatformRuntimeOperations['voiceOver']>(async () => ({
    enabled: true,
    speech: 'Save, button',
  }));
  const device = session.device;
  const facts = {
    device: { ...deviceShape(device), providerMode: 'local' },
    operations: { voiceOver: { available: true } },
  } as RuntimeFacts<PlatformRuntimeOperations>;
  const binding = {
    device,
    owner: localRuntimeOwner('apple'),
    facts,
    operations: { voiceOver },
    [Symbol.asyncDispose]: async () => {},
  } satisfies DeviceBinding<PlatformRuntimeOperations>;
  const inspectFacts = vi.fn(async () => facts);
  const bound = vi.fn();
  const bindDevice: BindDeviceRuntime = async (_device, use) => {
    bound();
    return narrowDeviceBinding(binding, use);
  };
  return {
    voiceOver,
    inspectFacts,
    bound,
    prepared: prepareVoiceOver({
      platformServices: daemonPlatformServicesFixture(),
      session,
      device,
      req: {
        command: 'voiceover',
        positionals,
        session: session.name,
        token: 'test',
      },
      logPath: '/tmp/voiceover-test.log',
      inspectFacts,
      bindDevice,
    }),
  };
}

test('reads VoiceOver in the bound app without sending input', async () => {
  const { prepared, voiceOver } = prepare();
  const result = await prepared;
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  await expect(result.execute()).resolves.toEqual({ enabled: true, speech: 'Save, button' });
  expect(voiceOver).toHaveBeenCalledWith(
    expect.objectContaining({ options: { appBundleId: 'com.example.app' } }),
  );
});

test('rejects arguments before inspecting or binding the runtime', async () => {
  const { prepared, voiceOver, inspectFacts, bound } = prepare(['next']);
  await expect(prepared).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(inspectFacts).not.toHaveBeenCalled();
  expect(bound).not.toHaveBeenCalled();
  expect(voiceOver).not.toHaveBeenCalled();
});
