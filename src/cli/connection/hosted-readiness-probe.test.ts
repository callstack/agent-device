import { afterEach, expect, test, vi } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import type { AgentDeviceDevice } from '@agent-device/contracts/client';
import { observeHostedGuest, type ProbeClient } from './hosted-readiness-probe.ts';
import { startConnectBudget } from './hosted-readiness.ts';

afterEach(() => {
  vi.useRealTimers();
});

const TEXT_SIZE = { setting: 'text-size', category: 'large', platformValue: '1.0' };

function device(overrides: Partial<AgentDeviceDevice> = {}): AgentDeviceDevice {
  return {
    platform: 'android',
    target: 'mobile',
    kind: 'emulator',
    id: 'emulator-5554',
    name: 'Pixel',
    booted: true,
    ...overrides,
  } as AgentDeviceDevice;
}

function fakeClient(options: {
  devices?: Array<AgentDeviceDevice[] | Error>;
  settings?: Array<unknown>;
}) {
  const devices = [...(options.devices ?? [[device()]])];
  const settings = [...(options.settings ?? [TEXT_SIZE])];
  const list = vi.fn(async (_options: Record<string, unknown>) => {
    const next = devices.length > 1 ? devices.shift()! : devices[0]!;
    if (next instanceof Error) throw next;
    return next;
  });
  const update = vi.fn(async (_options: Record<string, unknown>) => {
    const next = settings.length > 1 ? settings.shift() : settings[0];
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    client: { devices: { list }, settings: { update } } as unknown as ProbeClient,
    list,
    update,
  };
}

function useFakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
}

const scope = { session: 'qa', daemonBaseUrl: 'https://daemon.example' };

test('an unleased route reads text size from the single booted device it found', async () => {
  const { client, update } = fakeClient({});
  const budget = startConnectBudget({ totalMs: 240_000 });
  const target = await observeHostedGuest(client, {
    platform: 'android',
    scope,
    budget,
    expectedId: undefined,
  });
  expect(target).toEqual({ platform: 'android', id: 'emulator-5554' });
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({
      setting: 'text-size',
      platform: 'android',
      serial: 'emulator-5554',
      session: 'qa',
    }),
  );
  expect(update.mock.calls[0]![0]).not.toHaveProperty('state');
  budget.dispose();
});

test('an iOS read selects the simulator by udid', async () => {
  const { client, update } = fakeClient({
    devices: [[device({ platform: 'ios', kind: 'simulator', id: 'SIM-1' })]],
    settings: [
      { setting: 'text-size', category: 'large', platformValue: 'UICTContentSizeCategoryL' },
    ],
  });
  const budget = startConnectBudget({ totalMs: 240_000 });
  await observeHostedGuest(client, { platform: 'ios', scope, budget, expectedId: undefined });
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ udid: 'SIM-1' }));
  budget.dispose();
});

test('a leased route reads the device its lease names without listing devices', async () => {
  const { client, list, update } = fakeClient({});
  const budget = startConnectBudget({ totalMs: 240_000 });
  const target = await observeHostedGuest(client, {
    platform: 'android',
    scope: { ...scope, leaseId: 'lease-1' },
    budget,
    leasedId: 'emulator-5560',
  });
  expect(list).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ leaseId: 'lease-1', serial: 'emulator-5560' }),
  );
  expect(target).toEqual({ platform: 'android', id: 'emulator-5560' });
  budget.dispose();
});

test('a revalidation that finds another device fails as target_mismatch', async () => {
  const { client, update } = fakeClient({ devices: [[device({ id: 'emulator-5556' })]] });
  const budget = startConnectBudget({ totalMs: 240_000 });
  await expect(
    observeHostedGuest(client, { platform: 'android', scope, budget, expectedId: 'emulator-5554' }),
  ).rejects.toMatchObject({ details: { reason: 'target_mismatch' } });
  expect(update).not.toHaveBeenCalled();
  budget.dispose();
});

test('a device that is still booting is polled until it boots', async () => {
  useFakeClock();
  const { client, list } = fakeClient({
    devices: [[], [device({ booted: false })], [device()]],
  });
  const budget = startConnectBudget({ totalMs: 240_000 });
  const observed = observeHostedGuest(client, {
    platform: 'android',
    scope,
    budget,
    expectedId: undefined,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(observed).resolves.toEqual({ platform: 'android', id: 'emulator-5554' });
  expect(list).toHaveBeenCalledTimes(3);
  budget.dispose();
});

test('two booted devices fail as target_mismatch without picking one', async () => {
  const { client, update } = fakeClient({
    devices: [[device(), device({ id: 'emulator-5556' })]],
  });
  const budget = startConnectBudget({ totalMs: 240_000 });
  await expect(
    observeHostedGuest(client, { platform: 'android', scope, budget, expectedId: undefined }),
  ).rejects.toMatchObject({ details: { reason: 'target_mismatch', bootedCount: 2 } });
  expect(update).not.toHaveBeenCalled();
  budget.dispose();
});

test('only devices of another platform or physical devices fail as target_mismatch', async () => {
  const { client } = fakeClient({
    devices: [[device({ platform: 'ios', kind: 'simulator' }), device({ kind: 'device' })]],
  });
  const budget = startConnectBudget({ totalMs: 240_000 });
  await expect(
    observeHostedGuest(client, { platform: 'android', scope, budget, expectedId: undefined }),
  ).rejects.toMatchObject({ details: { reason: 'target_mismatch', foreignCount: 2 } });
  budget.dispose();
});

test.each([
  { name: 'an empty reply', reply: {} },
  { name: 'an unknown category', reply: { ...TEXT_SIZE, category: 'huge' } },
  { name: 'a blank platform value', reply: { ...TEXT_SIZE, platformValue: ' ' } },
  { name: 'another setting', reply: { ...TEXT_SIZE, setting: 'appearance' } },
])('$name fails at once as probe_invalid_reply', async ({ reply }) => {
  const { client, update } = fakeClient({ settings: [reply] });
  const budget = startConnectBudget({ totalMs: 240_000 });
  await expect(
    observeHostedGuest(client, { platform: 'android', scope, budget, leasedId: undefined }),
  ).rejects.toMatchObject({ details: { reason: 'probe_invalid_reply', stage: 'probe' } });
  expect(update).toHaveBeenCalledTimes(1);
  budget.dispose();
});

test.each(['UNSUPPORTED_OPERATION', 'NOT_IMPLEMENTED', 'UNSUPPORTED_PLATFORM'])(
  'a daemon that answers %s fails as probe_unsupported with the cause',
  async (code) => {
    const cause = new AppError(code, 'no');
    const { client } = fakeClient({ settings: [cause] });
    const budget = startConnectBudget({ totalMs: 240_000 });
    await expect(
      observeHostedGuest(client, { platform: 'ios', scope, budget, leasedId: undefined }),
    ).rejects.toMatchObject({ details: { reason: 'probe_unsupported', causeCode: code }, cause });
    budget.dispose();
  },
);

test('a refused credential fails at once and keeps its own code', async () => {
  const { client, update } = fakeClient({ settings: [new AppError('UNAUTHORIZED', 'no')] });
  const budget = startConnectBudget({ totalMs: 240_000 });
  await expect(
    observeHostedGuest(client, { platform: 'ios', scope, budget, leasedId: undefined }),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED', details: { stage: 'probe' } });
  expect(update).toHaveBeenCalledTimes(1);
  budget.dispose();
});

test('a typed transient transport failure is retried, a failure with the same text is not', async () => {
  useFakeClock();
  const transient = new AppError('COMMAND_FAILED', 'Daemon unavailable', {
    reason: 'remote_daemon_unavailable',
  });
  const { client, update } = fakeClient({ settings: [transient, TEXT_SIZE] });
  const budget = startConnectBudget({ totalMs: 240_000 });
  const observed = observeHostedGuest(client, {
    platform: 'android',
    scope,
    budget,
    leasedId: undefined,
  });
  await vi.advanceTimersByTimeAsync(250);
  await expect(observed).resolves.toBeDefined();
  expect(update).toHaveBeenCalledTimes(2);

  const sameText = fakeClient({ settings: [new AppError('COMMAND_FAILED', 'Daemon unavailable')] });
  await expect(
    observeHostedGuest(sameText.client, {
      platform: 'android',
      scope,
      budget,
      leasedId: undefined,
    }),
  ).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  expect(sameText.update).toHaveBeenCalledTimes(1);
  budget.dispose();
});

test('a guest that never answers ends at the deadline as connect_timeout', async () => {
  useFakeClock();
  const { client } = fakeClient({ devices: [[]] });
  const budget = startConnectBudget({ totalMs: 10_000 });
  const observed = observeHostedGuest(client, {
    platform: 'android',
    scope,
    budget,
    expectedId: undefined,
  });
  const settled = expect(observed).rejects.toMatchObject({
    details: { reason: 'connect_timeout', stage: 'probe' },
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await settled;
  budget.dispose();
});
