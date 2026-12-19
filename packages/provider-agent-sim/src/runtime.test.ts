import assert from 'node:assert/strict';
import { devNull } from 'node:os';
import { test } from 'vitest';

import { phoneInteractor, selectedPhone } from './phone.ts';
import { createRuntime } from './runtime.ts';
import { createSnapshotReader, parseSnapshot } from './snapshot.ts';

const status = 'p\trunning\tiPhone18,1\nq\tstopped\tiPhone18,2\n';
const app = 'com.apple.Preferences';
const general = {
  ref: 'e18',
  role: 'button',
  label: 'General',
  id: 'general',
  frame: [16, 293.5, 370, 52],
};
const screen = JSON.stringify({ app, orientation: 'portrait', elements: [general] });
const lease = (leaseId: string) => ({
  leaseId,
  tenantId: 'tenant',
  runId: 'run',
  backend: 'ios-instance' as const,
  leaseProvider: 'agent-sim',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER,
});

test('selection never substitutes another phone for a missing or stopped one', () => {
  assert.equal(selectedPhone(status).id, 'agent-sim:p');
  const two = status + 'r\trunning\tiPhone18,1\n';
  assert.equal(selectedPhone(two, 'r').name, 'r');
  assert.throws(() => selectedPhone(two), { code: 'DEVICE_NOT_FOUND' });
  assert.throws(() => selectedPhone(status, 'q'), { code: 'DEVICE_NOT_FOUND' });
  assert.throws(() => selectedPhone(status, 'missing'), { code: 'DEVICE_NOT_FOUND' });
  assert.throws(() => selectedPhone('--all running iPhone18,1'), { code: 'DEVICE_NOT_FOUND' });
});

test('a provider binding drives only its leased phone and expires before reuse', async () => {
  const calls: string[][] = [];
  const { runtime, platformModule } = createRuntime(async (args) => {
    calls.push(args);
    if (args[2] === 'screenshot') return 'size (402x874)';
    return args[0] === 'status' ? status : screen;
  });
  const { allocate, release } = runtime.leaseLifecycle;
  assert.equal(await runtime.deviceInventoryProvider({}), null);
  await assert.rejects(allocate({ ...lease('foreign'), backend: 'android-instance' }), {
    code: 'UNSUPPORTED_OPERATION',
  });
  assert.equal(calls.length, 0);
  const result = await allocate(lease('first'), { flags: { device: 'p' } });
  assert.ok(result);
  const { device } = result;
  assert.equal(device.appleOs, 'ios');
  assert.equal(runtime.ownsDevice({ ...device, id: 'native' }), false);
  assert.deepEqual(
    await runtime.deviceInventoryProvider({ leaseProvider: 'agent-sim', leaseId: 'second' }),
    [],
  );
  await assert.rejects(allocate(lease('second')), { code: 'DEVICE_IN_USE' });
  const platform = await platformModule.loadRuntime({
    snapshot: {
      presentIosAcquisition: ({ acquisition }) => ({
        backend: 'xctest',
        producer: acquisition.producer,
        nodes: [...acquisition.nodes],
      }),
    },
  });
  const binding = await platform.bind({
    device,
    intent: { kind: 'ordinary' },
    scope: {
      signal: new AbortController().signal,
      diagnostics: { emit() {} },
      progress: { report() {} },
    },
  });
  const { operations, facts } = binding;
  assert.equal(facts.operations.fillPoint.available, false);
  assert.equal(facts.operations.prepareAppleRunner.available, false);
  assert.ok(operations.captureSnapshot && operations.tapPoint && operations.captureScreenshot);
  const snapshot = await operations.captureSnapshot({ options: { appBundleId: app } });
  assert.equal(snapshot.producer, 'agent-sim-ax');
  assert.deepEqual(snapshot.nodes?.[0]?.rect, { x: 16, y: 293.5, width: 370, height: 52 });
  assert.equal(snapshot.nodes?.[0]?.index, 0);
  assert.equal(snapshot.nodes?.[0]?.identifier, 'general');
  assert.ok(snapshot.nodes?.[0] && !('ref' in snapshot.nodes[0]));
  const tap = () =>
    operations.tapPoint!({
      point: { x: 201, y: 320 },
      options: {
        button: 'primary',
        count: 1,
        intervalMs: 0,
        holdMs: 0,
        jitterPx: 0,
        doubleTap: false,
      },
    });
  await tap();
  await operations.captureScreenshot({ outPath: '/tmp/screen with spaces.png' });
  assert.deepEqual(calls.slice(-4), [
    ['--device', 'p', 'snapshot', '--json'],
    ['--device', 'p', 'screenshot', '--scale', '1', '--out', devNull],
    ['--device', 'p', 'tap', '201', '320'],
    ['--device', 'p', 'screenshot', '--scale', '1', '--out', '/tmp/screen with spaces.png'],
  ]);
  await release(lease('first'));
  await allocate(lease('second'));
  const count = calls.length;
  await assert.rejects(tap(), { code: 'UNSUPPORTED_OPERATION' });
  await binding[Symbol.asyncDispose]();
  await runtime.shutdown();
  assert.equal(calls.length, count);
});

test('release during discovery cannot resurrect a lease', async () => {
  const discovery = Promise.withResolvers<string>();
  const { runtime } = createRuntime(() => discovery.promise);
  const pending = runtime.leaseLifecycle.allocate(lease('pending'));
  await runtime.leaseLifecycle.release(lease('pending'));
  discovery.resolve(status);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(runtime.getInteractor(selectedPhone(status)), undefined);
});

test('a busy app retries its snapshot without replaying launch or publishing SpringBoard', async () => {
  const calls: string[][] = [];
  const phone = phoneInteractor(
    async (args) => {
      calls.push(args);
      if (args[2] === 'screenshot') return 'size (402x874)';
      if (args[2] !== 'snapshot') return '';
      return calls.length === 2
        ? JSON.stringify({ app, app_not_answering: true, elements: [] })
        : screen;
    },
    'p',
    new AbortController().signal,
  );
  await phone.open(app);
  const snapshot = await phone.snapshot({ appBundleId: app });
  assert.ok('acquisition' in snapshot && snapshot.acquisition.nodes[0]?.label === 'General');
  await phone.close(app);
  assert.deepEqual(calls, [
    ['--device', 'p', 'launch', app],
    ['--device', 'p', 'snapshot', '--json'],
    ['--device', 'p', 'snapshot', '--json'],
    ['--device', 'p', 'screenshot', '--scale', '1', '--out', devNull],
    ['--device', 'p', 'terminate', app],
  ]);
});

test('invalid inputs never reach the CLI and a different foreground app cannot supply refs', async () => {
  const phone = phoneInteractor(
    async () => assert.fail('unexpected call'),
    'p',
    new AbortController().signal,
  );
  await assert.rejects(phone.open('--logs'), { code: 'INVALID_ARGS' });
  await assert.rejects(phone.close('app;exit'), { code: 'INVALID_ARGS' });
  await assert.rejects(phone.tap(-1, 0), { code: 'INVALID_ARGS' });
  assert.throws(() => parseSnapshot(screen, 'com.example.Other'), { code: 'COMMAND_FAILED' });
  assert.throws(() => parseSnapshot('invalid'), { code: 'COMMAND_FAILED' });
  assert.throws(() => parseSnapshot('{"elements":[{}]}'), { code: 'COMMAND_FAILED' });
});

test('a switch row targets its activation point and keeps the accessibility state', () => {
  const row = { ...general, point: [340, 320], states: ['disabled', 'selected'] };
  const item = parseSnapshot(JSON.stringify({ app, elements: [row] }))?.nodes[0];
  assert.ok(item?.rect);
  assert.equal(item.rect.x + item.rect.width / 2, 340);
  assert.equal(item.rect.y + item.rect.height / 2, 320);
  assert.equal(item.enabled, false);
  assert.equal(item.selected, true);
});

test('measure the viewport once per orientation and refuse invalid dimensions', async () => {
  const read = createSnapshotReader();
  const portrait = parseSnapshot(screen);
  assert.ok(portrait);
  const first = await read(portrait, async () => '/dev/null (402x874)');
  assert.deepEqual(first.acquisition.viewport, {
    kind: 'reported',
    rect: { x: 0, y: 0, width: 402, height: 874 },
  });
  await read(portrait, async () => assert.fail('measured twice'));
  const rotated = { ...portrait, orientation: 'landscapeLeft' };
  await assert.rejects(
    read(rotated, async () => '(0x402)'),
    { code: 'COMMAND_FAILED' },
  );
  const next = await read(rotated, async () => '/dev/null (874x402)');
  assert.deepEqual(next.acquisition.viewport, {
    kind: 'reported',
    rect: { x: 0, y: 0, width: 874, height: 402 },
  });
});
