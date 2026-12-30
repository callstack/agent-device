import { appBundleId, setup, refused, delivered, node } from './bind.fixtures.ts';
import { test, expect } from 'vitest';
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
test('Back sends one verified contact and requires two observations of the destination', async () => {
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
  await b.back(input);
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(delivered).toHaveBeenCalledOnce();
  expect(b.captureForegroundOwner).toHaveBeenCalledTimes(5);
});
test('Back refuses an absent, covered, foreign or ambiguous system button', async () => {
  for (const nodes of [
    [bar],
    [...tree, button],
    [bar, { ...button, pid: 42 }],
    [bar, { ...button, role: 'UIButton' }],
    tree,
  ]) {
    const b = setup(nodes, nodes);
    await expect(b.back(input)).rejects.toMatchObject(refused);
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
