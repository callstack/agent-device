import { beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { iosRunnerOverrides, performGestureApple } from './interactions.ts';
import { runAppleRunnerCommand } from './core/runner-client.ts';
import { bindMacOsLeafFixture } from './__tests__/macos-leaf.fixtures.ts';
import { AppError } from '@agent-device/kernel/errors';
import { gestureRefusalMessage } from '@agent-device/contracts/gesture-admission';
import { APPLE_MULTI_TOUCH_UNSUPPORTED_HINTS } from './multitouch-support.ts';
import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import type { RunnerCommand } from '@agent-device/apple-runner';
import { TEXT_ENTRY_ROUTES } from '@agent-device/contracts/interactor-types';
import {
  IOS_TEST_DEVICE,
  IOS_TEST_SIMULATOR,
  MACOS_TEST_DEVICE,
  TVOS_TEST_SIMULATOR,
  VISIONOS_TEST_SIMULATOR,
} from './core/__tests__/apple-core-stub-helpers.ts';

vi.mock('./core/runner-client.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./core/runner-client.ts')>();
  return { ...actual, runAppleRunnerCommand: vi.fn(actual.runAppleRunnerCommand) };
});

const runnerActual =
  await vi.importActual<typeof import('./core/runner-client.ts')>('./core/runner-client.ts');

const mockRunAppleRunnerCommand = vi.mocked(runAppleRunnerCommand);

beforeEach(() => {
  vi.resetAllMocks();
  mockRunAppleRunnerCommand.mockImplementation(runnerActual.runAppleRunnerCommand);
});

function twoFingerPanPlan(): Extract<GesturePlan, { topology: 'multi' }> {
  return {
    topology: 'multi',
    intent: 'pan',
    durationMs: 32,
    viewport: { x: 0, y: 0, width: 400, height: 800 },
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, point: { x: 100, y: 80 } },
          { offsetMs: 16, point: { x: 110, y: 85 } },
          { offsetMs: 32, point: { x: 120, y: 90 } },
        ],
      },
      {
        pointerId: 1,
        samples: [
          { offsetMs: 0, point: { x: 100, y: 120 } },
          { offsetMs: 16, point: { x: 110, y: 125 } },
          { offsetMs: 32, point: { x: 120, y: 130 } },
        ],
      },
    ],
  };
}

function singlePanPlan(): Extract<GesturePlan, { topology: 'single' }> {
  return {
    topology: 'single',
    intent: 'pan',
    executionProfile: 'timed-pan',
    durationMs: 500,
    viewport: { x: 0, y: 0, width: 400, height: 800 },
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, point: { x: 100, y: 200 } },
          { offsetMs: 500, point: { x: 180, y: 160 } },
        ],
      },
    ],
  };
}

test('iosRunnerOverrides uses synthesized iOS coordinate taps', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({});

  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await overrides.tap(100, 200);
  await overrides.focus(110, 210);

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'tap',
    x: 100,
    y: 200,
    synthesized: true,
    appBundleId: 'com.example.App',
  });
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[1]?.[1], {
    command: 'tap',
    x: 110,
    y: 210,
    synthesized: true,
    appBundleId: 'com.example.App',
  });
});

test('iosRunnerOverrides uses synthesized iOS coordinate taps for selectors', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({});

  const { overrides } = iosRunnerOverrides(
    IOS_TEST_DEVICE,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await overrides.tapElementSelector!({
    key: 'label',
    value: 'General',
    expectedPoint: { x: 200, y: 300 },
  });

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'tap',
    selectorKey: 'label',
    selectorValue: 'General',
    allowNonHittableCoordinateFallback: undefined,
    x: 200,
    y: 300,
    synthesized: true,
    appBundleId: 'com.example.App',
  });
});

test('iosRunnerOverrides does not request synthesis for visionOS coordinate taps', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({});

  const { overrides } = iosRunnerOverrides(
    VISIONOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await overrides.tap(100, 200);

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'tap',
    x: 100,
    y: 200,
    appBundleId: 'com.example.App',
  });
});

test('iosRunnerOverrides does not request synthesis for visionOS selector taps', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({});

  const { overrides } = iosRunnerOverrides(
    VISIONOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await overrides.tapElementSelector!({
    key: 'label',
    value: 'General',
    expectedPoint: { x: 200, y: 300 },
  });

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'tap',
    selectorKey: 'label',
    selectorValue: 'General',
    allowNonHittableCoordinateFallback: undefined,
    x: 200,
    y: 300,
    appBundleId: 'com.example.App',
  });
});

test('iosRunnerOverrides does not request synthesis for visionOS fused presses', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({
    completedSteps: 3,
    sequenceResults: Array.from({ length: 3 }, () => ({ ok: true, kind: 'tap' })),
  });
  const { overrides } = iosRunnerOverrides(
    VISIONOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await overrides.pressPoint!(
    { x: 100, y: 200 },
    {
      button: 'primary',
      count: 3,
      intervalMs: 40,
      holdMs: 0,
      jitterPx: 2,
      doubleTap: false,
    },
  );

  const command = mockRunAppleRunnerCommand.mock.calls[0]?.[1] as RunnerCommand;
  assert.equal(command.command, 'sequence');
  assert.deepEqual(command.steps, [
    { kind: 'tap', x: 100, y: 200, pauseMs: 40 },
    { kind: 'tap', x: 102, y: 200, pauseMs: 40 },
    { kind: 'tap', x: 100, y: 202 },
  ]);
});

test('iosRunnerOverrides owns fused repeated presses with deterministic jitter', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({
    completedSteps: 3,
    sequenceResults: Array.from({ length: 3 }, () => ({ ok: true, kind: 'tap' })),
  });
  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await overrides.pressPoint!(
    { x: 100, y: 200 },
    {
      button: 'primary',
      count: 3,
      intervalMs: 40,
      holdMs: 0,
      jitterPx: 2,
      doubleTap: false,
    },
  );

  const command = mockRunAppleRunnerCommand.mock.calls[0]?.[1] as RunnerCommand;
  assert.equal(command.command, 'sequence');
  assert.deepEqual(command.steps, [
    { kind: 'tap', x: 100, y: 200, synthesized: true, pauseMs: 40 },
    { kind: 'tap', x: 102, y: 200, synthesized: true, continuesSeries: true, pauseMs: 40 },
    { kind: 'tap', x: 100, y: 202, synthesized: true, continuesSeries: true },
  ]);
});

test('a macOS alternate-button press goes to the installed leaf with the device-bound runner', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({ clicked: true });
  const sent = { command: 'mouseClick', x: 1, y: 2, button: 'secondary' } as const;
  const leaf = bindMacOsLeafFixture({
    alternateClick: async (runner, _context, runnerOptions) =>
      await runner.run(sent, runnerOptions),
  });
  const context = { appBundleId: 'com.example.App' };
  const { overrides, runnerOpts } = iosRunnerOverrides(MACOS_TEST_DEVICE, context, process.env);

  const result = await overrides.pressPoint!(
    { x: 100, y: 200 },
    {
      button: 'secondary',
      count: 1,
      intervalMs: 0,
      holdMs: 0,
      jitterPx: 0,
      doubleTap: false,
    },
  );

  // The owner hands the leaf the point and the button; the leaf maps them to the wire command.
  assert.deepEqual(leaf.calls[0]?.args.slice(1), [
    context,
    runnerOpts,
    { x: 100, y: 200 },
    'secondary',
  ]);
  // The capability is bound to this device and reaches the one Apple runner.
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0], [MACOS_TEST_DEVICE, sent, runnerOpts]);
  assert.deepEqual(result, { clicked: true });
});

test('iosRunnerOverrides remaps a later chunk failure to global press indices', async () => {
  mockRunAppleRunnerCommand
    .mockResolvedValueOnce({
      sequenceOrientation: 1,
      completedSteps: 20,
      sequenceResults: Array.from({ length: 20 }, () => ({ ok: true, kind: 'tap' })),
    })
    .mockResolvedValueOnce({
      completedSteps: 2,
      failedStepIndex: 2,
      sequenceResults: [
        { ok: true, kind: 'tap' },
        { ok: true, kind: 'tap' },
        {
          ok: false,
          kind: 'tap',
          errorCode: 'UNSUPPORTED_OPERATION',
          errorMessage: 'tap blocked',
        },
      ],
    });
  const { overrides } = iosRunnerOverrides(IOS_TEST_SIMULATOR, {}, process.env);

  await assert.rejects(
    () =>
      overrides.pressPoint!(
        { x: 100, y: 200 },
        {
          button: 'primary',
          count: 25,
          intervalMs: 0,
          holdMs: 0,
          jitterPx: 0,
          doubleTap: false,
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.details?.failedStepIndex, 22);
      assert.equal(error.details?.completedSteps, 22);
      assert.equal(error.details?.chunkStepIndex, 2);
      return true;
    },
  );
  assert.deepEqual(
    mockRunAppleRunnerCommand.mock.calls.map((call) =>
      (call[1] as RunnerCommand).command === 'sequence'
        ? (call[1] as RunnerCommand & { steps: unknown[] }).steps.length
        : 0,
    ),
    [20, 5],
  );
});

test('iosRunnerOverrides reads and validates the fresh gesture viewport', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({ x: 10, y: 20, x2: 300, y2: 500 });
  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );
  assert.ok(overrides.gestureViewport);
  assert.deepEqual(await overrides.gestureViewport(), { x: 10, y: 20, width: 300, height: 500 });
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'gestureViewport',
    appBundleId: 'com.example.App',
  });
  await overrides.gestureViewport('including-keyboard');
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[1]?.[1], {
    command: 'gestureViewport',
    appBundleId: 'com.example.App',
    includesKeyboard: true,
  });
  mockRunAppleRunnerCommand.mockResolvedValue({ x: 0, y: 0, x2: 0, y2: 500 });
  await assert.rejects(() => overrides.gestureViewport!(), { code: 'COMMAND_FAILED' });
});

for (const [name, device] of [
  ['macOS', MACOS_TEST_DEVICE],
  ['tvOS', TVOS_TEST_SIMULATOR],
] as const) {
  test(`iosRunnerOverrides keeps ${name} coordinate taps on the standard path`, async () => {
    mockRunAppleRunnerCommand.mockResolvedValue({});

    const { overrides } = iosRunnerOverrides(
      device,
      {
        appBundleId: 'com.example.App',
      },
      process.env,
    );

    await overrides.tap(100, 200);

    assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
      command: 'tap',
      x: 100,
      y: 200,
      appBundleId: 'com.example.App',
    });
  });
}

test('performGestureApple sends exact two-pointer pan samples through gesture', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({ transformed: true });
  const plan = twoFingerPanPlan();

  const result = await performGestureApple(
    IOS_TEST_SIMULATOR,
    { appBundleId: 'com.example.App' },
    {},
    plan,
  );

  assert.deepEqual(result, { transformed: true });
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'gesture',
    gesturePlan: plan,
    appBundleId: 'com.example.App',
  });
});

test('performGestureApple sends two-pointer samples to a physical iOS device', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({ transformed: true });
  const plan = twoFingerPanPlan();

  const result = await performGestureApple(
    IOS_TEST_DEVICE,
    { appBundleId: 'com.example.App' },
    {},
    plan,
  );

  assert.deepEqual(result, { transformed: true });
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'gesture',
    gesturePlan: plan,
    appBundleId: 'com.example.App',
  });
});

test('Apple admission and execution share the same multi-touch refusal', async () => {
  // Admission is now the Apple owner's `performMultiTouchGesturePlan` fact composed with the
  // shared refusal wording (R42); execution keeps its defensive adapter check. The two must
  // still say the same thing, which is what this pins.
  const admissionMessage = gestureRefusalMessage(MACOS_TEST_DEVICE, 'multi-touch', 'pan');

  await assert.rejects(
    () => performGestureApple(MACOS_TEST_DEVICE, {}, {}, twoFingerPanPlan()),
    (error: unknown) =>
      error instanceof AppError &&
      error.code === 'UNSUPPORTED_OPERATION' &&
      error.message === admissionMessage &&
      error.details?.hint === APPLE_MULTI_TOUCH_UNSUPPORTED_HINTS.macos,
  );
  assert.equal(mockRunAppleRunnerCommand.mock.calls.length, 0);
});

test('performGestureApple composes macOS one-contact plans with the drag executor', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({ dragged: true });
  const plan = singlePanPlan();

  await performGestureApple(MACOS_TEST_DEVICE, { appBundleId: 'com.example.App' }, {}, plan);

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'drag',
    x: 100,
    y: 200,
    x2: 180,
    y2: 160,
    durationMs: 500,
    appBundleId: 'com.example.App',
  });
});

test('performGestureApple composes tvOS one-contact plans with remote direction', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({ swiped: true });

  await performGestureApple(TVOS_TEST_SIMULATOR, {}, {}, singlePanPlan());

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'swipe',
    direction: 'right',
    appBundleId: undefined,
  });
});

test('iOS forwards scroll geometry and reports the shorter drag inside the form', async () => {
  const containerRect = { x: 0, y: 0, width: 390, height: 420 };
  const startOccluders = [{ x: 0, y: 390, width: 390, height: 30 }];
  mockRunAppleRunnerCommand.mockResolvedValueOnce({
    x: 195,
    y: 385,
    x2: 195,
    y2: 55,
    referenceWidth: 390,
    referenceHeight: 548,
  });
  const { overrides } = iosRunnerOverrides(IOS_TEST_SIMULATOR, {}, process.env);
  const result = await overrides.scroll('down', { containerRect, startOccluders });
  const command = mockRunAppleRunnerCommand.mock.calls[0]?.[1];
  assert.deepEqual(command?.scrollContainerRect, containerRect);
  assert.deepEqual(command?.scrollStartOccluders, startOccluders);
  assert.equal(result?.pixels, 330);
});

test('iosRunnerOverrides maps iOS scroll to a single fused scroll command', async () => {
  // The fused scroll resolves the frame and performs the duration-aware drag in one runner
  // lifecycle command; no separate interactionFrame request is needed.
  mockRunAppleRunnerCommand.mockResolvedValueOnce({
    x: 200,
    y: 540,
    x2: 200,
    y2: 260,
    referenceWidth: 400,
    referenceHeight: 800,
  });

  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  const result = await overrides.scroll('down', { durationMs: 50 });

  assert.equal(mockRunAppleRunnerCommand.mock.calls.length, 1);
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'scroll',
    direction: 'down',
    amount: 0.65,
    durationMs: 50,
    scrollReleaseBehavior: 'controlled',
    appBundleId: 'com.example.App',
  });
  assert.deepEqual(result, {
    x1: 200,
    y1: 540,
    x2: 200,
    y2: 260,
    referenceWidth: 400,
    referenceHeight: 800,
    amount: 0.65,
    pixels: 520,
    durationMs: 50,
  });
});

test('iosRunnerOverrides keeps explicit iOS scroll distance with the controlled default duration', async () => {
  mockRunAppleRunnerCommand.mockResolvedValueOnce({
    x: 200,
    y: 640,
    x2: 200,
    y2: 240,
    referenceWidth: 400,
    referenceHeight: 800,
  });

  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await overrides.scroll('down', { pixels: 400 });

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'scroll',
    direction: 'down',
    pixels: 400,
    durationMs: 400,
    scrollReleaseBehavior: 'controlled',
    appBundleId: 'com.example.App',
  });
});

test('iosRunnerOverrides materializes the controlled iOS default scroll amount', async () => {
  mockRunAppleRunnerCommand.mockResolvedValueOnce({
    x: 200,
    y: 540,
    x2: 200,
    y2: 260,
    referenceWidth: 400,
    referenceHeight: 800,
  });

  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  const result = await overrides.scroll('down');

  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'scroll',
    direction: 'down',
    amount: 0.65,
    durationMs: 400,
    scrollReleaseBehavior: 'controlled',
    appBundleId: 'com.example.App',
  });
  assert.deepEqual(result, {
    x1: 200,
    y1: 540,
    x2: 200,
    y2: 260,
    referenceWidth: 400,
    referenceHeight: 800,
    amount: 0.65,
    pixels: 520,
    durationMs: 400,
  });
});

test('iosRunnerOverrides maps tvOS scroll duration to remote press hold duration', async () => {
  mockRunAppleRunnerCommand.mockResolvedValueOnce({
    ok: true,
  });

  const { overrides } = iosRunnerOverrides(
    TVOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  const result = await overrides.scroll('down', { durationMs: 50 });

  assert.equal(mockRunAppleRunnerCommand.mock.calls.length, 1);
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'remotePress',
    remoteButton: 'down',
    durationMs: 50,
    appBundleId: 'com.example.App',
  });
  assert.deepEqual(result, { durationMs: 50 });
});

test('a macOS scroll goes to the installed leaf with the device-bound runner', async () => {
  mockRunAppleRunnerCommand.mockResolvedValueOnce({ x: 737.5, y: 476.5 });
  const sent = { command: 'desktopScroll', direction: 'down', pixels: 200 } as const;
  const leaf = bindMacOsLeafFixture({
    desktopScroll: async (runner, _context, runnerOptions) => await runner.run(sent, runnerOptions),
  });
  const context = { appBundleId: 'com.example.App' };
  const { overrides, runnerOpts } = iosRunnerOverrides(MACOS_TEST_DEVICE, context, process.env);

  const result = await overrides.scroll('down', { pixels: 200, durationMs: 50 });

  assert.deepEqual(leaf.calls[0]?.args.slice(1), [
    context,
    runnerOpts,
    'down',
    { pixels: 200, durationMs: 50 },
  ]);
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls, [[MACOS_TEST_DEVICE, sent, runnerOpts]]);
  assert.deepEqual(result, { x: 737.5, y: 476.5 });
});

test('iosRunnerOverrides rejects macOS desktop scroll duration above the shared cap', async () => {
  const { overrides } = iosRunnerOverrides(
    MACOS_TEST_DEVICE,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  await assert.rejects(() => overrides.scroll('down', { pixels: 200, durationMs: 10_001 }), {
    code: 'INVALID_ARGS',
  });
  assert.equal(mockRunAppleRunnerCommand.mock.calls.length, 0);
});

// #1588 widened `Interactor.type` to a bag purely so a `textEntryRoute` string
// could escape the runner. This narrowing replaced it: the runner wire payload
// is untrusted JSON, and exactly one typed field crosses into
// TypeTextBackendResult.
test('iosRunnerOverrides narrows the runner type payload to the text-entry route', async () => {
  mockRunAppleRunnerCommand.mockResolvedValueOnce({
    textEntryRoute: 'synthesized-first-responder',
    verified: true,
    referenceWidth: 400,
    referenceHeight: 800,
  });

  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  assert.deepEqual(await overrides.type('hello', 25), {
    textEntryRoute: 'synthesized-first-responder',
  });
});

test('iosRunnerOverrides reports no route when the runner names one it does not model', async () => {
  mockRunAppleRunnerCommand.mockResolvedValueOnce({ textEntryRoute: 'unmodelled-route' });

  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    {
      appBundleId: 'com.example.App',
    },
    process.env,
  );

  assert.deepEqual(await overrides.type('hello'), {});
});

// Route parity: dropping an unmodelled route (above) is only safe while the TS
// union names every route the Swift runner can assign. Read the producers
// rather than trusting the union — a fifth route added on the Swift side would
// otherwise disappear from the `type` response with nothing turning red.
test('TEXT_ENTRY_ROUTES names every route the Swift runner assigns', () => {
  const runnerTestsDir = path.resolve(
    import.meta.dirname,
    '../../../apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests',
  );
  const swiftRoutes = new Set<string>();
  for (const entry of fs.readdirSync(runnerTestsDir)) {
    if (!entry.endsWith('.swift')) continue;
    const source = fs.readFileSync(path.join(runnerTestsDir, entry), 'utf8');
    for (const match of source.matchAll(/textEntryRoute[^"\n]*"([^"\n]+)"/g)) {
      swiftRoutes.add(match[1]!);
    }
  }

  assert.ok(swiftRoutes.size > 0, 'expected to find textEntryRoute literals in the runner sources');
  assert.deepEqual([...swiftRoutes].sort(), [...TEXT_ENTRY_ROUTES].sort());
});

test('an iOS single point press carries request evidence into the native tap command', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({});
  const { overrides } = iosRunnerOverrides(
    IOS_TEST_SIMULATOR,
    { appBundleId: 'com.example.App' },
    process.env,
  );
  const evidence = {
    targetBundleId: 'com.example.App',
    point: { x: 100, y: 200 },
    textInputRects: [{ x: 0, y: 0, width: 30, height: 40 }],
  };
  await overrides.pressPoint!(
    { x: 100, y: 200 },
    {
      button: 'primary',
      count: 1,
      intervalMs: 0,
      holdMs: 0,
      jitterPx: 0,
      doubleTap: false,
      coordinateTapTextInputEvidence: evidence,
    },
  );
  assert.deepEqual(mockRunAppleRunnerCommand.mock.calls[0]?.[1], {
    command: 'tap',
    x: 100,
    y: 200,
    synthesized: true,
    appBundleId: 'com.example.App',
    coordinateTapTextInputEvidence: evidence,
  });
});

test('only opted-in handheld simulator fills request keyboard-preserving field edits', async () => {
  mockRunAppleRunnerCommand.mockResolvedValue({});
  for (const [device, setting, enabled] of [
    [IOS_TEST_SIMULATOR, '1', true],
    [IOS_TEST_SIMULATOR, 'true', true],
    [IOS_TEST_SIMULATOR, 'yes', true],
    [IOS_TEST_SIMULATOR, 'on', true],
    [IOS_TEST_SIMULATOR, '0', undefined],
    [IOS_TEST_SIMULATOR, undefined, undefined],
    [IOS_TEST_DEVICE, '1', undefined],
    [TVOS_TEST_SIMULATOR, '1', undefined],
    [VISIONOS_TEST_SIMULATOR, '1', undefined],
  ] as const) {
    const { overrides } = iosRunnerOverrides(
      device,
      {},
      {
        AGENT_DEVICE_IOS_SIMULATOR_FIELD_EDITS: setting,
      },
    );
    mockRunAppleRunnerCommand.mockClear();
    await overrides.fill!(1, 2, 'hello');
    assert.equal(mockRunAppleRunnerCommand.mock.calls.length, 1);
    assert.equal(mockRunAppleRunnerCommand.mock.lastCall?.[1].simulatorFieldEdits, enabled);
    await overrides.type!('hello');
    assert.equal(mockRunAppleRunnerCommand.mock.calls.length, 2);
    assert.equal(mockRunAppleRunnerCommand.mock.lastCall?.[1].simulatorFieldEdits, undefined);
  }
});
