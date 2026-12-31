import {
  appBundleId,
  delivered,
  hit,
  landscape,
  node,
  panelHold,
  point,
  probe,
  refusal,
  setup,
  tap,
} from './bind.fixtures.ts';
import { expect, test, vi } from 'vitest';
import { sendSimulatorText, sendSimulatorContact, sendSimulatorFieldKey } from './contact.ts';
test.each([false, true])(
  'dismiss sends one toggle to a verified field (secure %s), then checks the same app',
  async (secure) => {
    const field = { ...node, type: secure ? 'SecureTextField' : 'TextField', focused: true };
    const size = secure ? { width: 844, height: 390 } : { width: 390, height: 844 };
    const key = {
      ...node,
      index: 1,
      identifier: 'key',
      type: 'Key',
      hittable: true,
      rect: { x: 10, y: size.height - 100, width: 30, height: 40 },
    };
    const shown = setup(
      [field, key],
      undefined,
      {
        kind: 'derived',
        treeBound: true,
        derivation: 'docked-tree',
        frame: { x: 0, y: size.height - 180, width: size.width, height: 180 },
      },
      appBundleId,
      size,
    );
    const hidden = await setup(
      [field],
      undefined,
      undefined,
      appBundleId,
      size,
    ).captureForegroundOwner();
    const visible = await shown.captureForegroundOwner();
    shown.captureForegroundOwner.mockResolvedValueOnce(visible).mockResolvedValueOnce(hidden);
    vi.mocked(sendSimulatorFieldKey).mockClear();
    await expect(shown.keyboardDismiss({ options: { appBundleId } })).resolves.toMatchObject({
      dismissed: true,
      visible: false,
    });
    expect(sendSimulatorFieldKey).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ expectedPid: 13 }),
      { identifier: 'row', secure },
      { x: 25, y: size.height - 80, ...size },
    );
  },
);

test('a landscape tap uses the panel point from both live receiver checks', async () => {
  const { querySelector, tapPoint, nativeHitTest } = setup(
    [node],
    [node],
    undefined,
    appBundleId,
    landscape,
  );
  nativeHitTest.mockResolvedValue({ ...hit, landscape });
  await querySelector(probe);
  await tapPoint(tap);
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(panelHold(20));
});

test('landscape holds keep the verified panel point for the requested duration', async () => {
  const b = setup([node], [node], undefined, appBundleId, landscape);
  b.nativeHitTest.mockResolvedValue({ ...hit, landscape });
  await b.querySelector(probe);
  await b.tapPoint({ ...tap, options: { ...tap.options, holdMs: 200 } });
  await b.longPressPoint({ point, appBundleId, targetIdentifier: 'row', durationMs: 800 });
  expect(b.nativeHitTest).toHaveBeenCalledTimes(4);
  for (const ms of [200, 800]) expect(sendSimulatorContact).toHaveBeenCalledWith(panelHold(ms));
});

test('landscape requires a stable panel and matching viewport', async () => {
  const { querySelector, tapPoint, nativeHitTest } = setup(
    [node],
    [node],
    undefined,
    appBundleId,
    landscape,
  );
  await expect(querySelector(probe)).rejects.toMatchObject(
    refusal('display orientation or owner changed'),
  );
  nativeHitTest.mockResolvedValueOnce({ ...hit, landscape: { ...landscape, width: 845 } });
  await expect(querySelector(probe)).rejects.toMatchObject(
    refusal('display orientation or owner changed'),
  );
  nativeHitTest.mockResolvedValue({ ...hit, landscape });
  await querySelector(probe);
  nativeHitTest.mockResolvedValueOnce({
    ...hit,
    landscape: { ...landscape, rotation: 'rot270', x: 270, y: 20 },
  });
  await expect(tapPoint(tap)).rejects.toMatchObject(refusal('receiver changed'));
  expect(delivered).not.toHaveBeenCalled();
});

test.each(['Button', 'Link'])(
  'landscape web %s needs a live page hit but delivers to its host',
  async (type) => {
    const web = {
      ...node,
      index: 1,
      pid: 42,
      role: 'WebAccessibilityObjectWrapper',
      type,
      identifier: undefined,
      label: 'Details',
      hittable: true,
    };
    const tree = [node, web];
    const b = setup(tree, tree, undefined, appBundleId, landscape);
    b.nativeHitTest.mockResolvedValue({ pid: 42, node: web, landscape });
    await expect(b.querySelector(probe)).rejects.toMatchObject(refusal('no named app receiver'));
    await b.pressCapture({ options: { appBundleId } }, appBundleId, new AbortController().signal);
    await b.querySelector(probe);
    await b.tapPoint(tap);
    expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ expectedPid: 13, rotation: 'rot90' }),
    );
  },
);

test('landscape WebKit fill binds the focus proof to the rotated viewport', async () => {
  const web = {
    ...node,
    index: 1,
    pid: 42,
    role: 'WebAccessibilityObjectWrapper',
    type: 'TextField',
    identifier: undefined,
    label: 'Name',
    hittable: true,
  };
  const tree = [node, web];
  const b = setup(tree, tree, undefined, appBundleId, landscape);
  b.nativeHitTest.mockResolvedValue({ pid: 42, node: web, landscape });
  await b.fillPoint({
    point,
    appBundleId,
    text: 'Ada',
    target: web,
    delayMs: 0,
    allowNonHittableCoordinateFallback: false,
  });
  expect(sendSimulatorText).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedPid: 13 }),
    'Ada',
    {
      fill: {
        webPid: 42,
        secure: false,
        label: 'Name',
        point: { x: 195, y: 125, width: 844, height: 390 },
      },
    },
  );
});
