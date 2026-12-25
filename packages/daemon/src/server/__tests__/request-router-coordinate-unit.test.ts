import { createTestDeviceInventoryGateways } from '@agent-device/device-selection/inventory-gateways-fixtures';
import { beforeEach, expect, test, vi } from 'vitest';
import path from 'node:path';
import type { DeviceRuntimeGateway } from '@agent-device/contracts/platform-runtime';
import type { PlatformRuntimeOperations } from '@agent-device/contracts/platform-runtime-operations';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { ScrollDirectionInput } from '@agent-device/contracts/scroll-runtime';
import type { FillPointInput, TapPointInput } from '@agent-device/contracts/touch-runtime';
import type { GestureCommandInput } from '@agent-device/contracts/gesture-plan-types';
import { buildGesturePlan, singlePointerPlanEndpoints } from '@agent-device/gestures/gesture-plan';
import { AppError } from '@agent-device/kernel/errors';
import { recordDisplayDensity } from '@agent-device/host-kit/display-density-scope';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';
import {
  ANDROID_EMULATOR,
  IOS_SIMULATOR,
  createTestHostEnvironment,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { createTouchCommandSurface } from '../../__tests__/support/touch-command-surface-fake.ts';
import { forwardingCreateCommandSurface } from '../../__tests__/support/command-surface-fake.ts';
import { clearAndroidObservationFixture } from '../../__tests__/support/android-observation-fixture.ts';
import {
  createRequestHandler,
  lifecycleDeviceRuntimeGateway,
} from '../../__tests__/support/test-device-runtime-gateway.ts';
import { makeSessionStore } from '../../__tests__/support/store-factory.ts';
import type { DaemonRequest } from '../../core/daemon-request.ts';
import { LeaseRegistry } from '../../resources/lease-registry.ts';

vi.mock('../../core/device/device-ready.ts', () => ({ ensureDeviceReady: vi.fn(async () => {}) }));

vi.mock('@agent-device/capture-kit/screenshot-overlay', () => ({
  annotateScreenshotWithRefs: async () => [
    { ref: 'e1', rect: RECT, overlayRect: RECT, center: { x: 300, y: 550 } },
  ],
}));

const SESSION = 'coordinate-session';
const SCREEN = { x: 0, y: 0, width: 1080, height: 2400 };
const LABEL = { unit: 'dp', pixelDensity: 2.5 };
const RECT = { x: 100, y: 500, width: 400, height: 100 };
const RECT_DP = { x: 40, y: 200, width: 160, height: 40 };
const COVER = { kind: 'toolbar', rect: { x: 0, y: 0, width: 1080, height: 250 } };
const COVER_DP = { rect: { x: 0, y: 0, width: 432, height: 100 } };
const available = { available: true } as const;

/** What the Android owner received, in physical pixels, and what it is set to answer. */
const sent = {
  taps: [] as TapPointInput[],
  fills: [] as FillPointInput[],
  gestures: [] as GestureCommandInput[],
  scrolls: [] as ScrollDirectionInput[],
};
let sparse = false;
let screenshotExtra: Record<string, number> = {};
let failure: AppError | undefined;
/** The density a press or screenshot measures; `undefined` when it captures nothing. */
let capturedDensity: number | undefined;
/** What the owner's `readDisplayDensity` answers, and how often it was asked. */
let deviceDensity: number | undefined;
let densityReads = 0;
/** When set, every read after the first answers no density, as a device can after a step. */
let onlyFirstReadAnswers = false;

beforeEach(() => {
  for (const list of Object.values(sent)) list.length = 0;
  sparse = false;
  screenshotExtra = {};
  failure = undefined;
  capturedDensity = undefined;
  deviceDensity = 2.5;
  densityReads = 0;
  onlyFirstReadAnswers = false;
});

/** One field at a fixed pixel rect, which every snapshot and selector reads. */
const capture = async (): Promise<SnapshotResult> => ({
  backend: 'android',
  producer: 'android-uiautomator',
  nodes: [{ ref: 'e1', index: 0, role: 'textbox', label: 'Name', rect: RECT, hittable: true }],
});

const record =
  <T, A>(list: T[], answer: A) =>
  async (input: T) => {
    list.push(input);
    if (failure) throw failure;
    return answer;
  };

const captureSnapshot = vi.fn(capture);

/** The owner operations these requests reach, on top of the lifecycle fixture's. */
const OWNER: Partial<PlatformRuntimeOperations> = {
  captureSnapshot,
  captureSnapshotWithoutActiveApp: capture,
  performGesturePlan: async () => ({}),
  performDirectionalFlingPlan: async () => ({}),
  captureScreenshot: async () => ({}),
  gestureViewport: async () => SCREEN,
  readDisplayDensity: async () => {
    densityReads += 1;
    return densityReads > 1 && onlyFirstReadAnswers ? undefined : deviceDensity;
  },
  tapPoint: async (input: TapPointInput) => {
    // A press that settles captures, and that capture measures the display.
    if (capturedDensity !== undefined) recordDisplayDensity(ANDROID_EMULATOR.id, capturedDensity);
    return await record(sent.taps, {})(input);
  },
  fillPoint: record(sent.fills, {}),
  scrollDirection: record(sent.scrolls, {
    report: { pixels: 1000, x1: 540, y1: 1500, x2: 540, y2: 500, keyboardMinY: 1500 },
  }),
};

async function facts(device: DeviceInfo) {
  const base = await lifecycleDeviceRuntimeGateway.inspectFacts(device);
  const admitted = Object.fromEntries(
    Object.keys(OWNER).map((operation) => [operation, available]),
  );
  return { ...base, operations: { ...base.operations, ...admitted } };
}

const gateway: DeviceRuntimeGateway<PlatformRuntimeOperations> = {
  inspectFacts: facts,
  bind: async (binding) => {
    const lifecycle = await lifecycleDeviceRuntimeGateway.bind(binding);
    return {
      ...lifecycle,
      facts: await facts(binding.device),
      operations: { ...lifecycle.operations, ...OWNER },
    };
  },
  shutdown: async () => {},
};

/** Touches and captures through the owner, and plans gestures on the 1080x2400 pixel screen. */
const surface = createTouchCommandSurface({
  members: (config) => ({
    capture: {
      snapshot: async (options) => {
        if (sparse) {
          recordDisplayDensity(ANDROID_EMULATOR.id, 2);
          return {
            nodes: [],
            viewport: snapshotViewportSizeFrom(SCREEN),
            snapshotQuality: {
              state: 'sparse',
              backend: 'android-helper',
              reason: 'sparse',
              reasonCode: 'sparse-tree',
            },
          };
        }
        return {
          ...(await (await forwardingCreateCommandSurface(config)).capture.snapshot(options)),
          keyboard: { kind: 'visible', frame: { x: 0, y: 1500, width: 1080, height: 900 } },
          viewport: snapshotViewportSizeFrom(SCREEN),
        };
      },
      auditSnapshot: async () => ({
        findings: [
          {
            ref: 'e1',
            rect: RECT,
            role: 'textbox',
            kind: 'covered-control',
            severity: 'observation',
          },
        ],
        guidance: {},
        checks: { snapshot: 'complete' },
        limitations: [],
      }),
      screenshot: async () => {
        recordDisplayDensity(ANDROID_EMULATOR.id, capturedDensity, 'screenshot');
        return {
          path: '/tmp/coordinate-unit.png',
          width: 1080,
          height: 2400,
          ...screenshotExtra,
        };
      },
    },
    selectors: {
      find: async () => ({
        kind: 'list',
        matches: [{ ref: 'e1', node: { ref: 'e1', index: 0, rect: RECT, coveredBy: COVER } }],
      }),
    },
    interactions: {
      gesture: async ({ gesture }) => {
        sent.gestures.push(gesture);
        if (gesture.intent === 'drag') throw new Error('drag is not planned here');
        const plan = buildGesturePlan(gesture, SCREEN, 'android');
        if (plan.topology !== 'single') throw new Error('one pointer expected');
        const { start: from, end: to } = singlePointerPlanEndpoints(plan);
        return { kind: plan.intent, durationMs: plan.durationMs, pointerCount: 1, from, to };
      },
    },
  }),
});

function makeHandler(device: DeviceInfo | null = ANDROID_EMULATOR) {
  const sessionStore = makeSessionStore('agent-device-router-coordinates-');
  if (device) sessionStore.publish(SESSION, { name: SESSION, createdAt: 1, actions: [], device });
  const handler = createRequestHandler({
    host: createTestHostEnvironment(),
    createCommandSurface: surface,
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    token: 'test-token',
    sessionStore,
    leaseRegistry: new LeaseRegistry(),
    deviceInventoryGateways: createTestDeviceInventoryGateways({
      local: async () => [ANDROID_EMULATOR, IOS_SIMULATOR],
    }),
    trackDownloadableArtifact: () => 'artifact-id',
    deviceRuntimeGateway: gateway,
    androidObservation: clearAndroidObservationFixture,
  });
  return { handler, sessionStore };
}

function request(
  command: string,
  overrides: Partial<DaemonRequest> = {},
  unit = 'dp',
): DaemonRequest {
  return {
    token: 'test-token',
    session: SESSION,
    command,
    positionals: [],
    flags: { noRecord: true },
    ...overrides,
    meta: { sessionExplicit: true, coordinateUnit: unit as 'dp', ...overrides.meta },
  };
}

const pan = (origin = { x: 100, y: 200 }, flags: DaemonRequest['flags'] = { noRecord: true }) =>
  request('gesture', {
    input: { kind: 'pan', origin, delta: { x: 0, y: 40 }, durationMs: 200 },
    flags,
  });
const panOrigins = () =>
  sent.gestures.map((gesture) => ('origin' in gesture ? gesture.origin : undefined));
const points = (list: Array<{ point: unknown }>) => list.map(({ point }) => point);
const PRESS_STEP = { command: 'press', positionals: ['100', '200'], flags: { noRecord: true } };

test('a dp pan is dispatched and recorded in pixels and answered in dp', async () => {
  const { handler, sessionStore } = makeHandler();

  const response = await handler(pan(undefined, {}));

  expect(panOrigins()).toEqual([{ x: 250, y: 500 }]);
  expect(response).toMatchObject({
    ok: true,
    data: { from: { x: 100, y: 200 }, to: { x: 100, y: 240 }, coordinates: LABEL },
  });
  expect(sessionStore.get(SESSION)?.actions.map((action) => action.positionals)).toEqual([
    ['pan', '250', '500', '0', '100', '200'],
  ]);
});

test.each([
  {
    name: 'press rounds its dp point and jitter to whole pixels',
    req: request('press', {
      positionals: ['100.3', '200'],
      flags: { noRecord: true, jitterPx: 4 },
    }),
    sent: () => points(sent.taps),
    expected: [{ x: 251, y: 500 }],
    data: { x: 251 / 2.5, y: 200, jitterPx: 4 },
  },
  {
    name: 'fill keeps its text and converts only the point',
    req: request('fill', { positionals: ['10', '20', 'apples'] }),
    sent: () => sent.fills.map(({ point, text }) => ({ ...point, text })),
    expected: [{ x: 25, y: 50, text: 'apples' }],
    data: { x: 10, y: 20 },
  },
  {
    name: 'find … fill forwards the nested fill answer in dp',
    req: request('find', { positionals: ['label', 'Name', 'fill', 'apples'] }),
    sent: () => points(sent.fills),
    expected: [{ x: 300, y: 550 }],
    data: { x: 120, y: 220, referenceWidth: 200, referenceHeight: 240 },
  },
  {
    name: 'a fling distance with a fraction rounds to whole pixels',
    req: request('gesture', {
      input: { kind: 'fling', direction: 'up', origin: { x: 100, y: 600 }, distance: 12.5 },
    }),
    sent: () =>
      sent.gestures.map((gesture) => ('distance' in gesture ? gesture.distance : undefined)),
    expected: [31],
    data: { from: { x: 100, y: 600 } },
  },
  {
    name: 'scroll sends --pixels in pixels and reports the swipe and keyboard edge in dp',
    req: request('scroll', { positionals: ['down'], flags: { noRecord: true, pixels: 400 } }),
    sent: () => sent.scrolls.map(({ options }) => options.pixels),
    expected: [1000],
    data: { pixels: 400, x1: 216, y1: 600, y2: 200, keyboardMinY: 600 },
  },
  {
    name: 'snapshot reports node, keyboard, and viewport geometry in dp',
    req: request('snapshot'),
    data: {
      nodes: [{ rect: RECT_DP }],
      keyboard: { frame: { x: 0, y: 600, width: 432, height: 360 } },
      viewport: { width: 432, height: 960 },
    },
  },
  {
    name: 'a digest snapshot keeps the unit label',
    req: request('snapshot', { meta: { responseLevel: 'digest' } }),
  },
  {
    name: 'audit reports finding rects in dp',
    req: request('audit'),
    data: { findings: [{ rect: RECT_DP }] },
  },
  {
    name: 'find list reports each match and what covers it in dp',
    req: request('find', { positionals: ['label', 'Name', 'list'] }),
    data: { matches: [{ node: { rect: RECT_DP, coveredBy: COVER_DP } }] },
  },
  {
    name: 'open answers with its initial snapshot in dp',
    req: request('open', {
      session: 'foreground-open',
      positionals: ['com.example.app'],
      flags: { serial: ANDROID_EMULATOR.id },
    }),
    data: { snapshot: { nodes: [{ rect: RECT_DP }] } },
    device: null,
  },
  {
    name: 'a native Android request is unchanged and unlabeled',
    readsNoDensity: true,
    req: request('gesture', { input: pan().input }, 'native'),
    sent: panOrigins,
    expected: [{ x: 100, y: 200 }],
    label: undefined,
  },
  {
    name: 'dp on iOS is a no-op labeled in points',
    readsNoDensity: true,
    req: pan(),
    device: IOS_SIMULATOR,
    sent: panOrigins,
    expected: [{ x: 100, y: 200 }],
    label: { unit: 'pt' },
  },
  {
    name: 'each batch step converts once and the batch itself is not converted again',
    req: request('batch', { flags: { batchSteps: [PRESS_STEP, PRESS_STEP] } }),
    sent: () => points(sent.taps),
    expected: [
      { x: 250, y: 500 },
      { x: 250, y: 500 },
    ],
    data: { results: [{ data: { x: 100, coordinates: LABEL } }, { data: { coordinates: LABEL } }] },
    label: undefined,
  },
  {
    name: 'a sessionless Android capture, selected without --platform, is in dp',
    req: request('snapshot', { session: 'a', flags: { serial: ANDROID_EMULATOR.id } }),
    device: null,
    data: { nodes: [{ rect: RECT_DP }] },
  },
  {
    name: 'a sessionless iOS capture, selected without --platform, is labeled in points',
    req: request('snapshot', { session: 'i', flags: { udid: IOS_SIMULATOR.id } }),
    device: null,
    label: { unit: 'pt' },
  },
])('$name', async (row) => {
  const { req, sent: dispatched = () => [], expected = [], data = {}, device } = row;
  const label = 'label' in row ? row.label : LABEL;
  const { handler } = makeHandler(device);

  const response = await handler(req);

  expect(dispatched()).toEqual(expected);
  expect(response).toMatchObject({ ok: true, data });

  if (label) {
    expect(response).toHaveProperty('data.coordinates', label);
  } else {
    expect(response).not.toHaveProperty('data.coordinates');
  }

  if ('readsNoDensity' in row) {
    expect(densityReads).toBe(0);
  }
});

test.each([
  {
    name: 'android_fill_target_moved',
    fails: new AppError('COMMAND_FAILED', 'No visible field covers (25, 50)', {
      reason: 'android_fill_target_moved',
      point: { x: 25, y: 50 },
      movedToRect: { x: 0, y: 1000, width: 500, height: 100 },
    }),
    req: request('fill', { positionals: ['10', '20', 'apples'] }),
    details: { point: { x: 10, y: 20 }, movedToRect: { x: 0, y: 400, width: 200, height: 40 } },
  },
  {
    name: 'scroll_no_progress',
    fails: new AppError('COMMAND_FAILED', 'scroll down moved nothing', {
      reason: 'scroll_no_progress',
      containerRect: { x: 0, y: 250, width: 1080, height: 2000 },
      requestedPixels: 1000,
    }),
    req: request('scroll', { positionals: ['down'] }),
    details: { containerRect: { x: 0, y: 100, width: 432, height: 800 }, requestedPixels: 400 },
  },
  {
    name: 'GESTURE_TRAJECTORY_OUT_OF_BOUNDS',
    req: pan({ x: 100, y: 959 }),
    details: { viewport: { x: 0, y: 0, width: 432, height: 960 } },
  },
  {
    name: 'drag_endpoint_is_coordinates, whose suggested pan echoes the dp endpoints,',
    req: request('gesture', {
      input: { kind: 'drag', source: '100,200', destination: '100,400' },
    }),
    details: { pan: { x: 100, y: 200, dx: 0, dy: 200 } },
  },
  {
    name: 'blank fill target, refused as in native mode rather than filled at a converted point',
    req: request('fill', { positionals: ['', '5', 'hello'] }),
    details: { reason: 'fill_target_missing' },
  },
])('a $name refusal names its geometry in dp', async ({ fails, req, details }) => {
  failure = fails;
  const { handler } = makeHandler();

  const response = await handler(req);

  expect(response).toMatchObject({
    ok: false,
    error: { details: { ...details, coordinates: LABEL } },
  });
});

test('an unknown coordinate unit is refused before dispatch', async () => {
  const { handler } = makeHandler();

  const response = await handler(request('press', { positionals: ['100', '200'] }, 'mm'));

  expect(response).toMatchObject({ ok: false, error: { details: { dispatched: 'no' } } });
  expect(response).not.toHaveProperty('error.details.coordinates');
  expect(sent.taps).toEqual([]);
});

test('a native fractional scroll goes to the planner as sent, as before', async () => {
  const { handler } = makeHandler();

  const response = await handler(
    request('scroll', { positionals: ['down'], flags: { noRecord: true, pixels: 0.25 } }, 'native'),
  );

  expect(response).toMatchObject({ ok: true });
  expect(sent.scrolls.map(({ options }) => options.pixels)).toEqual([0.25]);
});

test.each([
  {
    name: 'fling distance',
    req: request(
      'gesture',
      { input: { kind: 'fling', direction: 'up', origin: { x: 100, y: 600 }, distance: 12.5 } },
      'native',
    ),
    message: 'Expected distance to be an integer.',
  },
  {
    name: 'press jitterPx above its ceiling',
    req: request(
      'press',
      { positionals: ['100', '200'], flags: { noRecord: true, jitterPx: 100.4 } },
      'native',
    ),
    message: 'jitter-px must be an integer between 0 and 100',
  },
])('a native fractional $name is refused, as before', async ({ req, message }) => {
  const { handler } = makeHandler();

  const response = await handler(req);

  expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS', message } });
  expect([...sent.taps, ...sent.gestures]).toEqual([]);
});

test.each([
  { name: 'a dp scroll on Android', device: ANDROID_EMULATOR, amount: 12.5, pixels: [31] },
  {
    name: 'a positive dp scroll below half a pixel',
    device: ANDROID_EMULATOR,
    amount: 0.1,
    pixels: [1],
  },
  {
    name: 'a dp scroll on iOS, where dp is the native unit',
    device: IOS_SIMULATOR,
    amount: 12.5,
    pixels: [12.5],
  },
])('$name sends $pixels', async ({ device, amount, pixels }) => {
  const { handler } = makeHandler(device);

  const response = await handler(
    request('scroll', { positionals: ['down'], flags: { noRecord: true, pixels: amount } }),
  );

  expect(response).toMatchObject({ ok: true });
  expect(sent.scrolls.map(({ options }) => options.pixels)).toEqual(pixels);
});

test('a result converts with the density its own capture measured, not the one the request read', async () => {
  capturedDensity = 2.5;
  deviceDensity = 2;
  const { handler } = makeHandler(ANDROID_EMULATOR);

  const response = await handler(request('press', { positionals: ['100', '200'] }));

  expect(points(sent.taps)).toEqual([{ x: 200, y: 400 }]);
  expect(response).toMatchObject({
    ok: true,
    data: { x: 80, y: 160, coordinates: { unit: 'dp', pixelDensity: 2.5 } },
  });
});

test('a density one request measured never reaches the next request', async () => {
  deviceDensity = 2;
  const { handler } = makeHandler(ANDROID_EMULATOR);
  capturedDensity = 3;
  await handler(request('press', { positionals: ['10', '20'] }, 'native'));
  capturedDensity = undefined;

  const response = await handler(request('press', { positionals: ['100', '200'] }));

  expect(response).toMatchObject({ ok: true, data: { coordinates: { pixelDensity: 2 } } });
});

test.each([undefined, 3])(
  'a sparse snapshot keeps its tree density with evidence density %s',
  async (density) => {
    sparse = true;
    deviceDensity = undefined;
    capturedDensity = density;
    const { handler } = makeHandler(ANDROID_EMULATOR);
    expect(await handler(request('snapshot'))).toMatchObject({
      ok: true,
      data: {
        fallbackScreenshotPath: '/tmp/coordinate-unit.png',
        viewport: { width: 540 },
        coordinates: { unit: 'dp', pixelDensity: 2 },
      },
    });
    expect(densityReads).toBe(0);
  },
);

test('a dp screenshot prefers the overlay tree density and keeps image coordinates', async () => {
  capturedDensity = 3;
  captureSnapshot.mockImplementationOnce(async () => {
    recordDisplayDensity(ANDROID_EMULATOR.id, 2);
    return await capture();
  });
  const { handler } = makeHandler();
  const response = await handler(
    request('screenshot', {
      positionals: ['/tmp/coordinate-unit.png'],
      flags: { noRecord: true, overlayRefs: true },
    }),
  );
  expect(response).toMatchObject({
    ok: true,
    data: {
      width: 1080,
      logicalWidth: 540,
      logicalHeight: 1200,
      coordinates: { unit: 'dp', pixelDensity: 2 },
      overlayRefs: [
        {
          rect: { x: 50, y: 250, width: 200, height: 50 },
          overlayRect: RECT,
          center: { x: 300, y: 550 },
        },
      ],
    },
  });
  expect(densityReads).toBe(0);
});

test('a dp screenshot reads device density only when its own capture has none', async () => {
  const { handler } = makeHandler(ANDROID_EMULATOR);
  const shot = () => handler(request('screenshot', { positionals: ['/tmp/coordinate-unit.png'] }));
  capturedDensity = 2;
  expect(await shot()).toMatchObject({ ok: true, data: { logicalWidth: 540 } });
  expect(densityReads).toBe(0);

  capturedDensity = undefined;
  expect(await shot()).toMatchObject({ ok: true, data: { logicalWidth: 432 } });
  expect(densityReads).toBe(1);

  deviceDensity = undefined;
  expect(await shot()).toMatchObject({ ok: true, data: { coordinates: { unit: 'px' } } });
  expect(densityReads).toBe(2);
});

test('an Android screenshot size stays fractional, a scaled one gets none, and a reported one stays', async () => {
  deviceDensity = 2.625;
  const { handler } = makeHandler(ANDROID_EMULATOR);
  const shot = (flags: DaemonRequest['flags'] = { noRecord: true }) =>
    handler(request('screenshot', { positionals: ['/tmp/coordinate-unit.png'], flags }));

  const unscaled = await shot();
  const scaled = await shot({ noRecord: true, screenshotScale: 0.5 });
  screenshotExtra = { pixelDensity: 1, logicalWidth: 1080, logicalHeight: 2400 };
  const reported = await shot();

  expect(unscaled).toMatchObject({ ok: true, data: { logicalWidth: 1080 / 2.625 } });
  expect(scaled.ok && scaled.data).not.toHaveProperty('logicalWidth');
  expect(reported).toMatchObject({
    ok: true,
    data: { pixelDensity: 1, logicalWidth: 1080, coordinates: { pixelDensity: 2.625 } },
  });
});

test.each([
  {
    name: 'read through its provider converts a dp press with it',
    density: 2.75,
    meta: {},
    taps: [{ x: 275, y: 550 }],
    press: { ok: true, data: { x: 100, y: 200, coordinates: { unit: 'dp', pixelDensity: 2.75 } } },
    snapshot: { ok: true, data: { coordinates: { unit: 'dp', pixelDensity: 2.75 } } },
  },
  {
    name: 'unreadable refuses a dp press and answers a snapshot in labeled pixels',
    density: undefined,
    meta: {},
    taps: [],
    press: {
      ok: false,
      error: { details: { reason: 'coordinate_unit_density_unknown', dispatched: 'no' } },
    },
    snapshot: { ok: true, data: { nodes: [{ rect: RECT }], coordinates: { unit: 'px' } } },
  },
  {
    name: 'unreadable but passed by the caller converts a dp press with it',
    density: undefined,
    meta: { coordinateDensity: 2 },
    taps: [{ x: 200, y: 400 }],
    press: { ok: true, data: { x: 100, y: 200, coordinates: { unit: 'dp', pixelDensity: 2 } } },
    snapshot: { ok: true, data: { nodes: [{ rect: { x: 50, y: 250 } }] } },
  },
])('a hosted device whose density is $name', async (row) => {
  deviceDensity = row.density;
  const { handler } = makeHandler({ ...ANDROID_EMULATOR, id: 'webdriver:android:lease-1' });

  expect(
    await handler(request('press', { positionals: ['100', '200'], meta: row.meta })),
  ).toMatchObject(row.press);
  expect(await handler(request('snapshot', { meta: row.meta }))).toMatchObject(row.snapshot);
  expect(points(sent.taps)).toEqual(row.taps);
});

test('a dp batch converts every step with the density its preflight read', async () => {
  onlyFirstReadAnswers = true;
  const { handler } = makeHandler();

  const response = await handler(
    request('batch', { flags: { batchSteps: [PRESS_STEP, PRESS_STEP] } }),
  );

  expect(response).toMatchObject({ ok: true });
  expect(points(sent.taps)).toEqual([
    { x: 250, y: 500 },
    { x: 250, y: 500 },
  ]);
  expect(densityReads).toBe(1);
});

test('a dp batch whose device reads no density is refused before its first step', async () => {
  deviceDensity = undefined;
  const { handler } = makeHandler({ ...ANDROID_EMULATOR, id: 'webdriver:android:lease-2' });
  const fill = { command: 'fill', positionals: ['@e1', 'a'], flags: { noRecord: true } };

  const response = await handler(request('batch', { flags: { batchSteps: [fill, PRESS_STEP] } }));

  expect(response).toMatchObject({
    ok: false,
    error: { details: { reason: 'coordinate_unit_density_unknown', step: 2, dispatched: 'no' } },
  });
  expect([...sent.fills, ...sent.taps]).toEqual([]);
});

test('a coordinateDensity that is not a positive number is refused before dispatch', async () => {
  const { handler } = makeHandler();

  const response = await handler(
    request('press', { positionals: ['100', '200'], meta: { coordinateDensity: 0 } }),
  );

  expect(response).toMatchObject({ ok: false, error: { code: 'INVALID_ARGS' } });
  expect(sent.taps).toEqual([]);
});

test('a dp path converts every sample point and keeps every offset', async () => {
  const { handler } = makeHandler();

  const response = await handler(
    request('gesture', {
      input: {
        kind: 'path',
        durationMs: 300,
        samples: [
          { offsetMs: 0, point: { x: 100, y: 200 } },
          { offsetMs: 150, point: { x: 100, y: 240 } },
          { offsetMs: 300, point: { x: 100, y: 200 } },
        ],
      },
    }),
  );

  expect(response).toMatchObject({ ok: true });
  expect(sent.gestures).toEqual([
    {
      intent: 'path',
      durationMs: 300,
      samples: [
        { offsetMs: 0, point: { x: 250, y: 500 } },
        { offsetMs: 150, point: { x: 250, y: 600 } },
        { offsetMs: 300, point: { x: 250, y: 500 } },
      ],
    },
  ]);
});
