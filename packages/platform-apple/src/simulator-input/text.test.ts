import { expect, test, vi } from 'vitest';
import {
  attachSnapshotCompleteTree,
  attachSnapshotViewportEvidence,
} from '@agent-device/contracts/snapshot-private-evidence';
import type { SnapshotResult } from '@agent-device/contracts/snapshot-runtime';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { AppError, discloseDispatch } from '@agent-device/kernel/errors';
import { bindNativeText } from './text.ts';

const appBundleId = 'dev.example';
const options = { appBundleId };
const field = { identifier: 'message', type: 'TextField' };
const point = { x: 120, y: 120 };
const fill = {
  appBundleId,
  point,
  target: field,
  text: 'Hello',
  delayMs: 0,
  allowNonHittableCoordinateFallback: false,
};
const refused = {
  code: 'COMMAND_FAILED',
  details: { dispatched: 'no', reason: 'simulator_press_unproven' },
};
const noDispatch = (code: string) => ({ code, details: { dispatched: 'no' } });
const absent = { kind: 'absent', treeBound: true } as const;
const keyboard = {
  kind: 'derived',
  derivation: 'docked-tree',
  frame: { x: 0, y: 509, width: 390, height: 335 },
  treeBound: true,
} as const;

function setup(changes: Partial<RawSnapshotNode> = {}, generation = 'app-1') {
  const node: RawSnapshotNode = {
    ...field,
    index: 0,
    pid: 13,
    focused: true,
    rect: { x: 0, y: 100, width: 390, height: 50 },
    ...changes,
  };
  const nodes: RawSnapshotNode[] = [
    node,
    {
      index: 1,
      pid: 13,
      type: 'Key',
      hittable: true,
      rect: { x: 20, y: 600, width: 20, height: 30 },
    },
  ];
  attachSnapshotViewportEvidence(nodes, {
    kind: 'reported',
    rect: { x: 0, y: 0, width: 390, height: 844 },
  });
  const snapshot: SnapshotResult = {
    backend: 'xctest',
    producer: 'simulator-ax-bridge',
    comparisonIdentity: {
      producer: 'simulator-ax-bridge',
      intent: 'full',
      lineage: { generation },
      presentationKey: {
        projection: 'raw',
        depth: null,
        scope: null,
        interactiveOnly: false,
        customActions: false,
      },
      residue: [],
    },
    nodes,
    truncated: false,
    foregroundOwnerApp: { bundleId: appBundleId },
    keyboard,
  };
  const send = vi.fn(async (_pid: number, _plan: unknown) => {});
  const press = vi.fn(async () => {});
  const capture = vi.fn(async () => snapshot);
  const receiver = vi.fn(async () => ({ node, press }));
  const operations = bindNativeText({
    capture,
    receiver,
    send: async (pid, plan) => {
      await send(pid, plan);
    },
    signal: new AbortController().signal,
  });
  return { ...operations, nodes, snapshot, capture, send, press };
}

test('focus waits for UIKit without sending a second tap', async () => {
  const b = setup({ focused: false });
  b.capture
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValue(setup().snapshot);
  await b.focusPoint({ options, point });
  expect(b.press).toHaveBeenCalledTimes(1);
  expect(b.capture).toHaveBeenCalledTimes(3);
});

test('a duplicate in the complete acquisition blocks a projected field', async () => {
  const b = setup();
  attachSnapshotCompleteTree(b.nodes, [...b.nodes, { ...field, index: 2, pid: 13 }]);
  await expect(b.typeText({ options, text: 'a', delayMs: 0 })).rejects.toMatchObject(refused);
  expect(b.send).not.toHaveBeenCalled();
});

test('type pins the focused field and allows LF in a multiline view', async () => {
  const b = setup({ type: 'TextView' });
  await b.typeText({ options, text: 'a\n🙂', delayMs: 10 });
  expect(b.send).toHaveBeenCalledExactlyOnceWith(13, {
    text: 'a\n🙂',
    delayMs: 10,
    focus: { identifier: 'message', secure: false, multiline: true },
  });
});

test('type refuses ambiguous fields, secure fields, and missing focus', async () => {
  for (const b of [
    setup({ focused: false }),
    setup({ identifier: '' }),
    setup({ role: 'WebAccessibilityObjectWrapper' }),
  ]) {
    await expect(b.typeText({ options, text: 'hello', delayMs: 0 })).rejects.toMatchObject(refused);
    expect(b.send).not.toHaveBeenCalled();
  }
  const secure = setup({ type: 'SecureTextField' });
  await expect(secure.typeText({ options, text: 'hello', delayMs: 0 })).rejects.toMatchObject(
    noDispatch('INVALID_ARGS'),
  );
  expect(secure.send).not.toHaveBeenCalled();
  const b = setup();
  b.nodes.push({ ...field, index: 2, pid: 13 });
  await expect(b.typeText({ options, text: 'a', delayMs: 0 })).rejects.toMatchObject(refused);
  expect(b.send).not.toHaveBeenCalled();
});

test('fill rejects an invalid edit or stale identity before the focus tap', async () => {
  const b = setup({ focused: false });
  for (const changes of [{ text: '\n' }, { text: 'a'.repeat(1025) }, { delayMs: 5000 }]) {
    await expect(b.fillPoint({ ...fill, ...changes })).rejects.toMatchObject(
      noDispatch('INVALID_ARGS'),
    );
  }
  for (const changes of [
    { target: { ...field, identifier: 'other' } },
    { allowNonHittableCoordinateFallback: true },
  ]) {
    await expect(b.fillPoint({ ...fill, ...changes })).rejects.toMatchObject(refused);
  }
  expect(b.press).not.toHaveBeenCalled();
  expect(b.send).not.toHaveBeenCalled();
});

test('secure fill permits clearing, refuses non-ASCII, and skips a redundant press', async () => {
  const target = { ...field, type: 'SecureTextField' };
  const b = setup(target);
  await expect(b.fillPoint({ ...fill, target, text: '🙂' })).rejects.toMatchObject(
    noDispatch('INVALID_ARGS'),
  );
  await b.fillPoint({ ...fill, target, text: '' });
  expect(b.press).not.toHaveBeenCalled();
  expect(b.send).toHaveBeenCalledExactlyOnceWith(13, {
    text: '',
    delayMs: 0,
    fill: { identifier: 'message', secure: true },
  });
});

test('a failed edit after a focus tap retains the prior dispatch', async () => {
  const b = setup({ focused: false });
  b.capture.mockResolvedValueOnce(b.snapshot).mockResolvedValue(setup().snapshot);
  b.send.mockRejectedValueOnce(discloseDispatch(new AppError('COMMAND_FAILED', 'refused'), 'no'));
  await expect(b.fillPoint(fill)).rejects.toMatchObject({
    details: { dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(b.press).toHaveBeenCalledExactlyOnceWith(50);
  expect(b.send).toHaveBeenCalledTimes(1);
});

test('focus requires the same field to report focus after delivery', async () => {
  const b = setup({ focused: false });
  b.capture
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValue(setup({ identifier: 'other' }).snapshot);
  await expect(b.focusPoint({ options, point })).rejects.toMatchObject({
    details: { reason: 'simulator_focus_unconfirmed', dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(b.press).toHaveBeenCalledExactlyOnceWith(20);
});

test('dismiss sends one key only while visible and verifies absence afterwards', async () => {
  const b = setup();
  await expect(b.keyboardStatus({ options })).resolves.toEqual({ kind: 'keyboard', visible: true });
  b.capture
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValue({ ...b.snapshot, keyboard: absent });
  await expect(b.keyboardDismiss({ options })).resolves.toMatchObject({
    dismissed: true,
    visible: false,
  });
  await expect(b.keyboardDismiss({ options })).resolves.toMatchObject({
    dismissed: false,
    wasVisible: false,
  });
  expect(b.send).toHaveBeenCalledExactlyOnceWith(13, {
    field: { identifier: 'message', secure: false },
    dismissKey: { width: 390, height: 844, x: 30, y: 615 },
  });
});

test('dismiss never toggles the keyboard on missing evidence', async () => {
  const b = setup();
  b.nodes.pop();
  await expect(b.keyboardDismiss({ options })).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    details: { reason: 'keyboard_dismiss_unavailable', dispatched: 'no' },
  });
  b.capture.mockResolvedValue({ ...b.snapshot, keyboard: undefined });
  await expect(b.keyboardDismiss({ options })).rejects.toMatchObject(
    noDispatch('OBSERVATION_UNAVAILABLE'),
  );
  expect(b.send).not.toHaveBeenCalled();
});

test('keyboard actions send unmodified named keys only', async () => {
  const b = setup();
  await expect(b.keyboardPress({ options, key: 'x', modifiers: [] })).rejects.toMatchObject(
    noDispatch('UNSUPPORTED_OPERATION'),
  );
  await b.keyboardEnter({ options });
  await b.keyboardPress({ options, key: 'delete', modifiers: [] });
  expect(b.send).toHaveBeenNthCalledWith(1, 13, {
    field: { identifier: 'message', secure: false },
    key: 'return',
  });
  expect(b.send).toHaveBeenNthCalledWith(2, 13, {
    field: { identifier: 'message', secure: false },
    key: 'delete',
  });
});

test('dismiss reports possible dispatch when the foreground owner changes after the key', async () => {
  const b = setup();
  b.capture
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValue({
      ...b.snapshot,
      keyboard: absent,
      foregroundOwnerApp: { bundleId: 'dev.other' },
    });
  await expect(b.keyboardDismiss({ options })).rejects.toMatchObject({
    details: { dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(b.send).toHaveBeenCalledTimes(1);
});

test('focus verifies the newly focused field on a fresh capture', async () => {
  const b = setup({ focused: false });
  b.capture.mockResolvedValueOnce(b.snapshot).mockResolvedValue(setup().snapshot);
  await b.focusPoint({ options, point });
  expect(b.press).toHaveBeenCalledTimes(1);
  expect(b.capture).toHaveBeenCalledTimes(2);
});

test('edits and keys refuse a changed generation, PID, frame or focus after preparation', async () => {
  for (const changed of [
    setup({}, 'app-2'),
    setup({ pid: 14 }),
    setup({ rect: { x: 0, y: 300, width: 390, height: 50 } }),
    setup({ focused: false }),
  ]) {
    const b = setup();
    for (const invoke of [
      () => b.typeText({ options, text: 'abc', delayMs: 0 }),
      () => b.fillPoint(fill),
      () => b.keyboardEnter({ options }),
      () => b.keyboardDismiss({ options }),
    ]) {
      b.capture.mockResolvedValueOnce(b.snapshot).mockResolvedValueOnce(changed.snapshot);
      await expect(invoke()).rejects.toMatchObject(refused);
    }
    expect(b.send).not.toHaveBeenCalled();
  }
});

test('a failed live capture reports prior dispatch only after the focus tap', async () => {
  const b = setup();
  b.capture.mockRejectedValueOnce(new AppError('COMMAND_FAILED', 'capture'));
  await expect(b.keyboardEnter({ options })).rejects.toMatchObject(noDispatch('COMMAND_FAILED'));
  b.capture.mockResolvedValueOnce(b.snapshot).mockRejectedValueOnce(new Error('check'));
  await expect(b.fillPoint(fill)).rejects.toMatchObject(noDispatch('UNKNOWN'));
  const c = setup({ focused: false });
  c.capture.mockResolvedValueOnce(c.snapshot).mockRejectedValueOnce(new Error('check'));
  await expect(c.fillPoint(fill)).rejects.toMatchObject({
    details: { dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(c.press).toHaveBeenCalledTimes(1);
  expect(c.send).not.toHaveBeenCalled();
});

test('focus rejects a replacement with the same identifier', async () => {
  for (const changed of [{ role: 'other' }, { rect: { x: 0, y: 300, width: 390, height: 50 } }]) {
    const b = setup({ focused: false });
    b.capture.mockResolvedValueOnce(b.snapshot).mockResolvedValue(setup(changed).snapshot);
    await expect(b.focusPoint({ options, point })).rejects.toMatchObject({
      details: { reason: 'simulator_focus_unconfirmed', dispatched: 'unknown', dispatchedSteps: 1 },
    });
    expect(b.press).toHaveBeenCalledOnce();
  }
});

test('dismiss cannot be confirmed by another generation with the same PID', async () => {
  const b = setup();
  b.capture
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValueOnce(b.snapshot)
    .mockResolvedValue({ ...setup({}, 'app-2').snapshot, keyboard: absent });
  await expect(b.keyboardDismiss({ options })).rejects.toMatchObject({
    details: { reason: 'keyboard_dismiss_unconfirmed', dispatched: 'unknown', dispatchedSteps: 1 },
  });
  expect(b.send).toHaveBeenCalledOnce();
});

test('keyboard status accepts visibility and measured facts without tree provenance', async () => {
  const b = setup();
  for (const fact of [
    { kind: 'visibility-only', visible: true },
    { kind: 'visibility-only', visible: false },
    { kind: 'absent' },
    { kind: 'visible', frame: keyboard.frame },
    { kind: 'derived', frame: keyboard.frame, derivation: 'docked-tree' },
  ] as const) {
    b.capture.mockResolvedValue({ ...b.snapshot, keyboard: fact });
    expect(await b.keyboardStatus({ options })).toMatchObject({
      visible: fact.kind === 'visibility-only' ? fact.visible : fact.kind !== 'absent',
    });
  }
  expect(b.send).not.toHaveBeenCalled();
});
