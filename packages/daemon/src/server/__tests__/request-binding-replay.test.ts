import { beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { getResolveTargetDeviceMock } from '../../__tests__/support/request-router-dispatch-mocks.ts';
import { maestroScriptSourceBundleFor } from '../../__tests__/support/replay-script-source-fixture.ts';
import { daemonPlatformServicesFixture } from '../../__tests__/support/platform-services-fixture.ts';
import { makeIosSession } from '../../__tests__/support/session-factories.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import { createReplaySession } from '../../sessions/handlers/session-replay-command.ts';
import { resolveRequestExecutionLockPlan } from '../request-binding.ts';
import { makeAndroidDevice, makeIosDevice } from './request-router-open-harness.ts';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import type { DaemonRequest } from '../../core/daemon-request.ts';

// Device resolution is the only path from lock planning to the platform inventory (simctl,
// xctrace, devicectl), so its call count is what a device-free replay must keep at zero.
const mockResolveTargetDevice = vi.mocked(getResolveTargetDeviceMock());

beforeEach(() => {
  mockResolveTargetDevice.mockReset();
});

const SCRIPT_ONLY_FLOW = 'appId: com.example.app\n---\n- evalScript: ${output.value = "ok"}\n';
const LAUNCH_FLOW = 'appId: com.example.app\n---\n- launchApp\n';

async function maestroReplay(
  session: string,
  flow: string,
  flags: DaemonRequest['flags'] = {},
): Promise<DaemonRequest> {
  const root = mkdtempForTestSync('agent-device-maestro-device-lock-');
  const flowPath = path.join(root, 'flow.yaml');
  fs.writeFileSync(flowPath, flow);
  return {
    token: 'test-token',
    session,
    command: 'replay',
    positionals: [flowPath],
    flags: {
      platform: 'ios',
      replayBackend: 'maestro',
      replayScriptSource: await maestroScriptSourceBundleFor(flowPath),
      ...flags,
    },
    meta: { cwd: root },
  };
}

test('a fresh device-free Maestro replay resolves and locks no device', async () => {
  const plan = await resolveRequestExecutionLockPlan({
    req: await maestroReplay('fresh', SCRIPT_ONLY_FLOW),
    sessionName: 'fresh',
    env: {},
  });

  expect(mockResolveTargetDevice).not.toHaveBeenCalled();
  expect(plan).toEqual({ keys: ['session:fresh'], deviceId: undefined });
});

test('a fresh Maestro replay that launches its app resolves and locks that app simulator', async () => {
  mockResolveTargetDevice.mockResolvedValue(makeIosDevice('SIM-WITH-APP'));

  const plan = await resolveRequestExecutionLockPlan({
    req: await maestroReplay('fresh', LAUNCH_FLOW),
    sessionName: 'fresh',
    env: {},
  });

  expect(mockResolveTargetDevice).toHaveBeenCalledWith(
    expect.objectContaining({ platform: 'ios' }),
    expect.objectContaining({ appleSimulatorAppTarget: 'com.example.app' }),
  );
  expect(plan).toEqual({
    keys: ['session:fresh', 'device:SIM-WITH-APP'],
    deviceId: 'SIM-WITH-APP',
  });
});

test('a device-free Maestro resume resolves and locks no device', async () => {
  const plan = await resolveRequestExecutionLockPlan({
    req: await maestroReplay('resume', SCRIPT_ONLY_FLOW, { replayFrom: 1 }),
    sessionName: 'resume',
    env: {},
  });

  expect(mockResolveTargetDevice).not.toHaveBeenCalled();
  expect(plan).toEqual({ keys: ['session:resume'], deviceId: undefined });
});

test('a Maestro resume with device steps keeps selector resolution', async () => {
  mockResolveTargetDevice.mockResolvedValue(makeIosDevice('SIM-SELECTED'));

  const plan = await resolveRequestExecutionLockPlan({
    req: await maestroReplay('resume', LAUNCH_FLOW, { replayFrom: 1 }),
    sessionName: 'resume',
    env: {},
  });

  // A resume does not pre-bind its app target; the request's own selector picks the device.
  expect(mockResolveTargetDevice).toHaveBeenCalledWith(
    expect.objectContaining({ platform: 'ios' }),
    expect.not.objectContaining({ appleSimulatorAppTarget: expect.anything() }),
  );
  expect(plan.keys).toEqual(['session:resume', 'device:SIM-SELECTED']);
});

test('a device-free Maestro replay on a bound session leaves the bound device unlocked', async () => {
  const plan = await resolveRequestExecutionLockPlan({
    req: await maestroReplay('bound', SCRIPT_ONLY_FLOW),
    sessionName: 'bound',
    existingDevice: makeIosDevice('SIM-BOUND'),
    env: {},
  });

  // The device id stays so the scope's session identity recheck still sees a rebind.
  expect(plan).toEqual({ keys: ['session:bound'], deviceId: 'SIM-BOUND' });
});

test('a Maestro replay with device steps on a bound session locks the bound device', async () => {
  const plan = await resolveRequestExecutionLockPlan({
    req: await maestroReplay('bound', LAUNCH_FLOW),
    sessionName: 'bound',
    existingDevice: makeIosDevice('SIM-BOUND'),
    env: {},
  });

  expect(plan).toEqual({ keys: ['session:bound', 'device:SIM-BOUND'], deviceId: 'SIM-BOUND' });
});

test('a bound session classifies a replay with its own device platform, not the requested one', async () => {
  const androidGuardedLaunch = [
    'appId: com.example.app',
    '---',
    '- runFlow:',
    '    when:',
    '      platform: Android',
    '    commands:',
    '      - launchApp',
    '- assertTrue: true',
    '',
  ].join('\n');

  // Lock policy backfills the session device's platform, so the Android branch runs on this device.
  const plan = await resolveRequestExecutionLockPlan({
    req: await maestroReplay('bound', androidGuardedLaunch, { platform: 'ios' }),
    sessionName: 'bound',
    existingDevice: makeAndroidDevice('emulator-bound'),
    env: {},
  });

  expect(plan.keys).toEqual(['session:bound', 'device:emulator-bound']);
});

test('a replay capture takes the bound device lock before it reads the screen', async () => {
  const sessionStore = makeSessionStore('agent-device-replay-capture-lock-');
  const session = makeIosSession('bound');
  sessionStore.publish('bound', session);
  const lockRefused = new Error('device lock refused');
  const retainDeviceExecutionLock = vi.fn(async (_deviceId: string) => {
    throw lockRefused;
  });
  const replay = createReplaySession('bound', '', sessionStore, {
    platformServices: daemonPlatformServicesFixture(),
    retainDeviceExecutionLock,
  });

  await expect(
    replay.observationStore.bindAuthority().capture({ flags: {}, logPath: '' }),
  ).rejects.toBe(lockRefused);
  expect(retainDeviceExecutionLock).toHaveBeenCalledWith(session.device.id);
});

test('resolveRequestExecutionLockPlan isolates record stop to the recording lane while preserving lock order', async () => {
  const existingDevice = makeIosDevice('SIM-001');
  const plan = (command: string, positionals: string[], device?: typeof existingDevice) =>
    resolveRequestExecutionLockPlan({
      req: { token: 't', session: 'qa-ios', command, positionals },
      sessionName: 'qa-ios',
      existingDevice: device,
      env: {},
    });
  expect(await plan('snapshot', [], existingDevice)).toEqual({
    keys: ['session:qa-ios', 'device:SIM-001'],
    deviceId: 'SIM-001',
  });
  expect(await plan('record', ['stop'], existingDevice)).toEqual({
    keys: ['recording:qa-ios'],
    deviceId: 'SIM-001',
  });
  expect(await plan('record', ['start'], existingDevice)).toEqual({
    keys: ['session:qa-ios', 'device:SIM-001', 'recording:qa-ios'],
    deviceId: 'SIM-001',
  });
  expect(await plan('close', [], existingDevice)).toEqual({
    keys: ['session:qa-ios', 'device:SIM-001', 'recording:qa-ios'],
    deviceId: 'SIM-001',
  });
  expect(await plan('record', ['stop'])).toEqual({
    keys: ['session:qa-ios'],
    deviceId: undefined,
  });
  expect(
    await resolveRequestExecutionLockPlan({
      req: { token: 't', session: 'qa-ios', command: 'record', positionals: ['stop'] },
      sessionName: 'qa-ios',
      existingDevice,
      existingRecordOnlySession: true,
      env: {},
    }),
  ).toEqual({
    keys: ['session:qa-ios', 'device:SIM-001', 'recording:qa-ios'],
    deviceId: 'SIM-001',
  });
});
