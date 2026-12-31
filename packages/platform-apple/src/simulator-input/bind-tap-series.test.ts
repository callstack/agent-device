import { expect, test, vi } from 'vitest';
import { delivered, tap, node, hit, probe, setup, refusal } from './bind.fixtures.ts';
import { sendSimulatorContact } from './contact.ts';

const coordinateTap = { ...tap, options: { ...tap.options, tapOrigin: 'coordinate' as const } };
const tappable = { ...node, hittable: true };

test('an explicit coordinate tap checks the app receiver twice and consumes any previous proof', async () => {
  const b = setup([tappable], [tappable]);
  await b.querySelector(probe);
  b.nativeHitTest.mockClear();
  b.captureForegroundOwner.mockClear();
  await b.tapPoint(coordinateTap);
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(1);
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledTimes(1);
  await expect(b.tapPoint(tap)).rejects.toMatchObject(refusal('no verified receiver for this tap'));
});

test('coordinates refuse ambiguous, unavailable, foreign or changed receivers before contact', async () => {
  for (const [nodes, guard] of [
    [[tappable, { ...tappable, index: 1 }], 'receiver is absent or ambiguous'],
    [[node], 'tap target is not interactive'],
    [[{ ...tappable, enabled: false }], 'tap target is not interactive'],
    [[{ ...tappable, hittable: false }], 'tap target is not interactive'],
  ] as const) {
    await expect(setup([...nodes], [...nodes]).tapPoint(coordinateTap)).rejects.toMatchObject(
      refusal(guard),
    );
    expect(delivered).not.toHaveBeenCalled();
  }
  const b = setup([tappable], [tappable]);
  b.nativeHitTest.mockResolvedValueOnce({ ...hit, pid: 99 });
  await expect(b.tapPoint(coordinateTap)).rejects.toMatchObject(
    refusal('receiver is absent or ambiguous'),
  );
  b.nativeHitTest
    .mockResolvedValueOnce(hit)
    .mockResolvedValueOnce({ ...hit, node: { ...node, label: 'Cover' } });
  await expect(b.tapPoint(coordinateTap)).rejects.toMatchObject(refusal('receiver changed'));
  expect(delivered).not.toHaveBeenCalled();
});

test('coordinates never dispatch on SpringBoard, outside the app or with an invalid hold', async () => {
  const b = setup([tappable], [tappable]);
  await expect(
    b.tapPoint({ ...coordinateTap, execution: { surface: 'springboard' } }),
  ).rejects.toMatchObject(refusal('an app session is required'));
  await expect(b.tapPoint({ ...coordinateTap, point: { x: 390, y: 120 } })).rejects.toMatchObject(
    refusal('point outside viewport'),
  );
  await expect(
    b.tapPoint({ ...coordinateTap, options: { ...coordinateTap.options, holdMs: 10001 } }),
  ).rejects.toMatchObject(refusal('use primary taps without jitter or double-tap'));
  expect(b.nativeHitTest).not.toHaveBeenCalled();
  expect(delivered).not.toHaveBeenCalled();
});

test('a repeated coordinate hold rechecks the receiver twice per contact', async () => {
  const b = setup([tappable], [tappable]);
  await b.tapPoint({
    ...coordinateTap,
    options: { ...coordinateTap.options, count: 3, holdMs: 125, intervalMs: 1 },
  });
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(3);
  expect(b.nativeHitTest).toHaveBeenCalledTimes(6);
  expect(delivered).toHaveBeenCalledTimes(3);
  for (const [contact] of vi.mocked(sendSimulatorContact).mock.calls)
    expect(contact.points.at(-1)?.ms).toBe(125);
});

test('a replacement after the first selector tap stops the series and reports partial dispatch', async () => {
  const b = setup([tappable], [tappable]);
  await b.querySelector(probe);
  b.nativeHitTest
    .mockResolvedValueOnce(hit)
    .mockResolvedValueOnce({ ...hit, node: { ...node, identifier: 'other' } });
  await expect(b.tapPoint({ ...tap, options: { ...tap.options, count: 3 } })).rejects.toMatchObject(
    {
      details: { dispatched: 'unknown', dispatchedSteps: 1 },
    },
  );
  expect(delivered).toHaveBeenCalledTimes(1);
});

test('cancellation in the interval preserves the first contact and prevents the next', async () => {
  const b = setup([tappable], [tappable]);
  delivered.mockImplementationOnce(() => b.controller.abort());
  await expect(
    b.tapPoint({
      ...coordinateTap,
      options: { ...coordinateTap.options, count: 2, intervalMs: 10000 },
    }),
  ).rejects.toMatchObject({
    details: {
      reason: 'request_canceled',
      dispatched: 'unknown',
      dispatchedSteps: 1,
      retriable: false,
    },
  });
  expect(delivered).toHaveBeenCalledTimes(1);
});

test('ref plans refuse before the first key even when the last probe matches it', async () => {
  const b = setup();
  await b.querySelector(probe);
  await expect(
    b.tapPoint({ ...tap, options: { ...tap.options, tapOrigin: 'ref-plan' } }),
  ).rejects.toMatchObject(refusal('press one ref at a time'));
  expect(delivered).not.toHaveBeenCalled();
});
test('a coordinate cannot use a presented tree that hides a duplicate', async () => {
  const b = setup([tappable], [tappable, { ...tappable, index: 1 }]);
  await expect(b.tapPoint(coordinateTap)).rejects.toMatchObject(
    refusal('receiver is absent or ambiguous'),
  );
  expect(delivered).not.toHaveBeenCalled();
});
