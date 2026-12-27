import { beforeEach, expect, test, vi } from 'vitest';
import { IOS_SIMULATOR } from '../__tests__/device-fixtures.ts';

const { queryAppleRunnerSelector, readAppleRunnerTouchReceiver } = vi.hoisted(() => ({
  queryAppleRunnerSelector: vi.fn(async (): Promise<Record<string, unknown>> => ({
    found: true,
  })),
  readAppleRunnerTouchReceiver: vi.fn(async (): Promise<Record<string, unknown>> => ({})),
}));

vi.mock('../core/runner-selector-query.ts', () => ({
  queryAppleRunnerSelector,
  readAppleRunnerTouchReceiver,
}));

import { bindAppleQuerySelectorRuntime } from '../runtime-selector-query.ts';

beforeEach(() => {
  queryAppleRunnerSelector.mockReset();
  queryAppleRunnerSelector.mockResolvedValue({ found: true });
  readAppleRunnerTouchReceiver.mockReset();
});

const APP = 'com.example.app';

function bind(signal?: AbortSignal) {
  return bindAppleQuerySelectorRuntime({
    device: IOS_SIMULATOR,
    signal: signal ?? new AbortController().signal,
  });
}

test('forwards the selector, app scope, and the full runner-execution projection', async () => {
  await bind().querySelector({
    selector: { key: 'id', value: 'submit-order' },
    options: { appBundleId: APP },
    execution: {
      requestId: 'req-9',
      logPath: '/tmp/runner.log',
      traceLogPath: '/tmp/trace.log',
      verbose: true,
      iosXctestrunFile: '/tmp/run.xctestrun',
    },
  });

  expect(queryAppleRunnerSelector).toHaveBeenCalledWith(
    IOS_SIMULATOR,
    { key: 'id', value: 'submit-order' },
    APP,
    expect.objectContaining({
      requestId: 'req-9',
      logPath: '/tmp/runner.log',
      traceLogPath: '/tmp/trace.log',
      verbose: true,
      iosXctestrunFile: '/tmp/run.xctestrun',
    }),
    undefined,
  );
});

test('forwards surface in runner call options for querySelector', async () => {
  await bind().querySelector({
    selector: { key: 'label', value: 'Settings' },
    execution: { surface: 'springboard' },
  });
  expect(queryAppleRunnerSelector).toHaveBeenLastCalledWith(
    IOS_SIMULATOR,
    { key: 'label', value: 'Settings' },
    undefined,
    expect.objectContaining({ surface: 'springboard' }),
    undefined,
  );

  await bind().querySelector({
    selector: { key: 'label', value: 'Submit' },
    options: { appBundleId: APP, surface: 'app' },
  });
  expect(queryAppleRunnerSelector).toHaveBeenLastCalledWith(
    IOS_SIMULATOR,
    { key: 'label', value: 'Submit' },
    APP,
    expect.objectContaining({ surface: 'app' }),
    undefined,
  );
});

test('the hittability probe forwards its mode and projects the runner reading', async () => {
  queryAppleRunnerSelector.mockResolvedValue({
    found: true,
    matchCount: 1,
    hittable: false,
    rect: { x: 294, y: 425, width: 88, height: 82 },
  });

  const result = await bind().querySelector({
    selector: { key: 'label', value: 'Delete Avocado' },
    probe: 'hittability',
  });

  expect(queryAppleRunnerSelector).toHaveBeenCalledWith(
    IOS_SIMULATOR,
    { key: 'label', value: 'Delete Avocado' },
    undefined,
    expect.anything(),
    'hittability',
  );
  expect(result).toEqual({
    found: true,
    hittability: {
      matchCount: 1,
      hittable: false,
      rect: { x: 294, y: 425, width: 88, height: 82 },
    },
  });
});

test('a probe reading with several matches carries a count and no frame', async () => {
  queryAppleRunnerSelector.mockResolvedValue({ found: true, matchCount: 2 });

  const result = await bind().querySelector({
    selector: { key: 'label', value: 'Delete' },
    probe: 'hittability',
  });

  expect(result).toEqual({ found: true, hittability: { matchCount: 2 } });
});

test('refuses an already-aborted binding signal without querying the runner', async () => {
  const controller = new AbortController();
  controller.abort();

  await expect(
    bind(controller.signal).querySelector({ selector: { key: 'label', value: 'Go' } }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(queryAppleRunnerSelector).not.toHaveBeenCalled();
});

test('projects the matched node to its rect and hittability', async () => {
  queryAppleRunnerSelector.mockResolvedValue({
    found: true,
    nodes: [{ index: 0, rect: { x: 1, y: 2, width: 3, height: 4 }, hittable: true }],
  });

  await expect(bind().querySelector({ selector: { key: 'label', value: 'Go' } })).resolves.toEqual({
    found: true,
    node: { rect: { x: 1, y: 2, width: 3, height: 4 }, hittable: true },
  });
});

test('a miss answers found:false with no node', async () => {
  queryAppleRunnerSelector.mockResolvedValue({ found: false, nodes: [] });

  await expect(
    bind().querySelector({ selector: { key: 'label', value: 'Gone' } }),
  ).resolves.toEqual({ found: false });
});

test('a node without a usable rect answers found without a node (the rescue stays fail-closed)', async () => {
  queryAppleRunnerSelector.mockResolvedValue({ found: true, nodes: [{ index: 0 }] });

  await expect(bind().querySelector({ selector: { key: 'label', value: 'Go' } })).resolves.toEqual({
    found: true,
  });
});

const TARGET_RECT = { x: 24, y: 210, width: 354, height: 44 };

function readTouchReceiver(data: Record<string, unknown>) {
  readAppleRunnerTouchReceiver.mockResolvedValue(data);
  return bind().querySelector({
    probe: 'touchReceiver',
    point: { x: 201, y: 232 },
    targetRect: TARGET_RECT,
    options: { appBundleId: APP },
  });
}

test('the touch receiver probe forwards the point and target, and projects a measured chain', async () => {
  const virtualContainer = {
    identifier: 'photos_layout',
    rect: { x: 0, y: 154, width: 440, height: 621 },
  };
  const result = await readTouchReceiver({
    receiverRead: 'measured',
    receiverChain: [
      { identifier: 'increment', label: 'Increment', rect: TARGET_RECT },
      { rect: { x: 0, y: 0, width: 402, height: 874 }, label: 7, virtualContainer },
      {
        rect: { x: 0, y: 72, width: 440, height: 884 },
        virtualContainer: { identifier: '   ', rect: virtualContainer.rect },
      },
    ],
  });

  expect(readAppleRunnerTouchReceiver).toHaveBeenCalledWith(
    IOS_SIMULATOR,
    { x: 201, y: 232 },
    TARGET_RECT,
    APP,
    expect.anything(),
  );
  expect(queryAppleRunnerSelector).not.toHaveBeenCalled();
  expect(result).toEqual({
    found: false,
    touchReceiver: {
      kind: 'measured',
      chain: [
        { identifier: 'increment', label: 'Increment', rect: TARGET_RECT },
        { rect: { x: 0, y: 0, width: 402, height: 874 }, virtualContainer },
        { rect: { x: 0, y: 72, width: 440, height: 884 } },
      ],
    },
  });
});

test('the touch receiver probe projects the parent run past an unnamed cover apart from the chain', async () => {
  const result = await readTouchReceiver({
    receiverRead: 'measured',
    receiverChain: [{ rect: TARGET_RECT, isElement: false, type: 'Other' }],
    receiverPastCover: [{ identifier: 'terms', rect: TARGET_RECT, isElement: true }],
  });

  expect(result).toEqual({
    found: false,
    touchReceiver: {
      kind: 'measured',
      chain: [{ rect: TARGET_RECT, isElement: false, type: 'Other' }],
      pastCover: [{ identifier: 'terms', rect: TARGET_RECT, isElement: true }],
    },
  });
  // An empty run carries no evidence: the reading stays the chain alone.
  await expect(
    readTouchReceiver({
      receiverRead: 'measured',
      receiverChain: [{ rect: TARGET_RECT }],
      receiverPastCover: [],
    }),
  ).resolves.toEqual({
    found: false,
    touchReceiver: { kind: 'measured', chain: [{ rect: TARGET_RECT }] },
  });
});

test('an unreadable parent run answers failed', async () => {
  for (const receiverPastCover of [
    'not-an-array',
    [{ rect: TARGET_RECT }, { label: 'No frame' }],
  ]) {
    await expect(
      readTouchReceiver({
        receiverRead: 'measured',
        receiverChain: [{ rect: TARGET_RECT }],
        receiverPastCover,
      }),
    ).resolves.toEqual({ found: false, touchReceiver: { kind: 'failed' } });
  }
});

test('the touch receiver probe keeps a windowed answer apart from a failed one', async () => {
  await expect(readTouchReceiver({ receiverRead: 'windowed' })).resolves.toEqual({
    found: false,
    touchReceiver: { kind: 'windowed' },
  });
  await expect(readTouchReceiver({ receiverRead: 'failed' })).resolves.toEqual({
    found: false,
    touchReceiver: { kind: 'failed' },
  });
});

test('a measured touch receiver chain with any unreadable element answers failed', async () => {
  for (const receiverChain of [[], [{ rect: TARGET_RECT }, { label: 'No frame' }], undefined]) {
    await expect(readTouchReceiver({ receiverRead: 'measured', receiverChain })).resolves.toEqual({
      found: false,
      touchReceiver: { kind: 'failed' },
    });
  }
});
