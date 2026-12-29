import { node, probe, tap, setup, refused, delivered } from './bind.fixtures.ts';
import { expect, test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { sendSimulatorContact } from './contact.ts';
const system = { surface: 'springboard' } as const;
const icon = {
  ...node,
  index: 1,
  parentIndex: 0,
  type: 'Icon',
  role: 'SBIconView',
  label: 'Files',
  identifier: 'Files',
  hittable: true,
};
const home = { ...node, type: 'Other', role: 'SBIconListModel' };
const systemProbe = { ...probe, options: undefined, execution: system };
const systemTap = { ...tap, appBundleId: undefined, execution: system };
async function iconProbe(candidate: RawSnapshotNode = icon, parent: RawSnapshotNode = home) {
  const owner = 'com.apple.springboard';
  const tree = [
    { ...home, role: 'SBHomeScreenWindow' },
    { ...home, index: 1, parentIndex: 0, role: 'SBRootFolderView' },
    { ...parent, index: 2, parentIndex: 1 },
    { ...candidate, index: 3, parentIndex: 2 },
  ];
  const b = setup(tree, tree, undefined, owner);
  b.nativeHitTest.mockResolvedValue({ pid: candidate.pid!, node: candidate });
  await b.pressCapture(
    { forPress: true, options: { ...system, appBundleId: owner } },
    owner,
    new AbortController().signal,
  );
  return b;
}
test('an explicit Home selector presses one measured icon using SpringBoard for both live hits and contact', async () => {
  const b = await iconProbe();
  await b.querySelector(systemProbe);
  await b.tapPoint(systemTap);
  expect(b.nativeHitTest).toHaveBeenCalledTimes(2);
  expect(sendSimulatorContact).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedPid: 13 }),
  );
  await expect(b.tapPoint(systemTap)).rejects.toMatchObject(refused);
});
test('non-Home hits, foreign processes, folders and unmeasured icons do not authorize a contact', async () => {
  for (const b of [
    await iconProbe(icon, { ...home, role: 'SBMainSwitcherWindow' }),
    await iconProbe({ ...icon, pid: 42 }),
    await iconProbe({ ...icon, label: 'Files folder' }),
    await iconProbe({ ...icon, role: 'SBWidgetIcon' }),
    await iconProbe({ ...icon, hittable: false }),
  ])
    await expect(b.querySelector(systemProbe)).rejects.toMatchObject(refused);
  expect(sendSimulatorContact).not.toHaveBeenCalled();
});
test('Home proofs cannot cross surfaces or authorize holds', async () => {
  for (const next of [
    tap,
    { ...tap, appBundleId: 'com.apple.springboard' },
    { ...systemTap, options: { ...tap.options, holdMs: 500 } },
  ]) {
    const b = await iconProbe();
    await b.querySelector(systemProbe);
    await expect(b.tapPoint(next)).rejects.toMatchObject(refused);
    expect(sendSimulatorContact).not.toHaveBeenCalled();
  }
});

test('only scene cards inside the active SpringBoard switcher accept a single press', async () => {
  const owner = 'com.apple.springboard';
  const window = { ...home, role: 'SBMainSwitcherWindow', identifier: 'SBSwitcherWindow:Main' };
  const content = {
    ...home,
    index: 1,
    parentIndex: 0,
    role: 'SBFluidSwitcherContentView',
    identifier: 'AppSwitcherContentView',
  };
  const card = {
    ...home,
    index: 2,
    parentIndex: 1,
    role: 'SBAppSwitcherAppAccessibilityElement',
    identifier: 'card:dev.app:sceneID:dev.app-default',
    label: 'Example',
    hittable: true,
  };
  async function prepare(tree: RawSnapshotNode[]) {
    const b = setup(tree, tree, undefined, owner);
    b.nativeHitTest.mockResolvedValue({ pid: 13, node: tree[2]! });
    await b.pressCapture(
      { forPress: true, options: { ...system, appBundleId: owner } },
      owner,
      new AbortController().signal,
    );
    return b;
  }
  for (const tree of [
    [{ ...window, role: 'SBHomeScreenWindow' }, content, card],
    [window, { ...content, pid: 91 }, card],
    [window, content, { ...card, identifier: 'handoff-banner' }],
    [window, content, { ...card, role: 'UILabel' }],
  ]) {
    const b = await prepare(tree);
    await expect(b.querySelector(systemProbe)).rejects.toMatchObject(refused);
    expect(delivered).not.toHaveBeenCalled();
  }
  const b = await prepare([window, content, card]);
  await b.querySelector(systemProbe);
  b.nativeHitTest.mockResolvedValue({
    pid: 13,
    node: { ...card, identifier: card.identifier + '2' },
  });
  await expect(b.tapPoint(systemTap)).rejects.toMatchObject(refused);
  expect(delivered).not.toHaveBeenCalled();
  const stable = await prepare([window, content, card]);
  await stable.querySelector(systemProbe);
  await stable.tapPoint(systemTap);
  expect(delivered).toHaveBeenCalledOnce();
});
