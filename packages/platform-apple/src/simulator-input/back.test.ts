import { landscape, appBundleId, setup, delivered, node, refusal } from './bind.fixtures.ts';
import { beforeEach, expect, test, vi } from 'vitest';
const delay = vi.hoisted(() => vi.fn<(ms: number) => Promise<void>>());
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers/promises')>()),
  setTimeout: delay,
}));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['performance'] });
  delay.mockReset().mockImplementation(async (ms) => {
    vi.advanceTimersByTime(ms);
  });
  return () => {
    vi.useRealTimers();
  };
});
const bar = { ...node, type: 'NavigationBar', identifier: 'Details' };
const button = {
  ...node,
  index: 1,
  parentIndex: 0,
  identifier: 'BackButton',
  label: 'Inbox',
  role: 'UIAccessibilityBackButtonElement',
};
const input = { options: { appBundleId } };
const tree = [bar, button];
function binding() {
  const b = setup(tree, tree);
  b.nativeHitTest.mockResolvedValue({ pid: 13, node: button });
  return b;
}
test.each([150, 149])(
  'Back sends one contact and confirms the destination when the 150 ms wait lasts %i ms',
  async (elapsed) => {
    const b = binding();
    const destination = [{ ...bar, identifier: 'Inbox' }];
    const initial = await b.captureForegroundOwner();
    const after = await setup(destination, destination).captureForegroundOwner();
    const transition = [...tree, ...destination];
    const moving = await setup(transition, transition).captureForegroundOwner();
    b.captureForegroundOwner
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(moving)
      .mockResolvedValue(after);
    b.captureForegroundOwner.mockClear();
    delay.mockImplementation(async (ms) => {
      vi.advanceTimersByTime(ms === 150 && delay.mock.calls.length === 3 ? elapsed : ms);
    });
    await b.back(input);
    const waits = elapsed === 150 ? [50, 50, 150] : [50, 50, 150, 150];
    expect(delay.mock.calls.map(([ms]) => ms)).toEqual(waits);
    expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
    expect(delivered).toHaveBeenCalledOnce();
    expect(b.captureForegroundOwner).toHaveBeenCalledTimes(1 + waits.length);
  },
);
test('Back refuses an absent, covered, foreign or ambiguous system button', async () => {
  const ineligible = {
    code: 'COMMAND_FAILED',
    details: { reason: 'back_swipe_not_dispatched', dispatched: 'no' },
  };
  for (const [nodes, expected] of [
    [[bar], ineligible],
    [[...tree, button], ineligible],
    [[bar, { ...button, pid: 42 }], ineligible],
    [[bar, { ...button, role: 'UIButton' }], ineligible],
    [tree, refusal('receiver is absent or ambiguous')],
  ] as const) {
    const b = setup([...nodes], [...nodes]);
    await expect(b.back(input)).rejects.toMatchObject(expected);
    expect(delivered).not.toHaveBeenCalled();
  }
});
test('Back never retries after a changed owner or unreadable confirmation', async () => {
  const b = binding();
  const initial = await b.captureForegroundOwner();
  b.captureForegroundOwner.mockResolvedValueOnce(initial).mockRejectedValue(new Error('gone'));
  await expect(b.back(input)).rejects.toMatchObject({
    details: { dispatched: 'unknown', reason: 'back_swipe_unverified' },
  });
  expect(delivered).toHaveBeenCalledOnce();
});

test('landscape Back requires a fresh panel hit and a confirmed destination', async () => {
  const b = setup(tree, tree, undefined, appBundleId, landscape);
  b.nativeHitTest.mockResolvedValue({ pid: 13, node: button, landscape });
  const destination = [{ ...bar, identifier: 'Inbox' }];
  const initial = await b.captureForegroundOwner();
  const after = await setup(
    destination,
    destination,
    undefined,
    appBundleId,
    landscape,
  ).captureForegroundOwner();
  b.captureForegroundOwner.mockResolvedValueOnce(initial).mockResolvedValue(after);
  await b.back(input);
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledOnce();
});
