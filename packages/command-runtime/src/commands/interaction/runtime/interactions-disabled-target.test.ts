import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { Point } from '@agent-device/kernel/snapshot';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import { createInteractionDevice } from './__tests__/test-utils/index.ts';
import { ref, selector } from './selector-read-utils.ts';

const button = (index: number, label: string, enabled?: boolean) => ({
  index,
  depth: 0,
  type: 'android.widget.Button',
  label,
  rect: { x: 0, y: index * 100, width: 200, height: 80 },
  hittable: true,
  ...(enabled === undefined ? {} : { enabled }),
});

function screen() {
  const taps: Point[] = [];
  const device = createInteractionDevice(
    makeSnapshotState([button(0, 'Save', false), button(1, 'Cancel', true), button(2, 'Help')]),
    {
      platform: 'android',
      tap: async (_context, point) => {
        taps.push(point);
      },
      longPress: async (_context, point) => {
        taps.push(point);
      },
    },
  );
  return { interactions: device.interactions, taps };
}

const session = { session: 'default' };
type Interactions = ReturnType<typeof screen>['interactions'];
type Disclosure = { targetHittable?: boolean; warningReason?: string; hint?: string };

test.each<[string, (on: Interactions) => Promise<Disclosure>]>([
  ['press by selector', (on) => on.press(selector('label="Save"'), session)],
  ['press by ref', (on) => on.press(ref('@e1'), session)],
  ['click', (on) => on.click(selector('label="Save"'), session)],
  ['longpress', (on) => on.longPress(selector('label="Save"'), session)],
])('%s on a disabled control is sent and says so', async (_name, act) => {
  const { interactions, taps } = screen();

  const result = await act(interactions);

  assert.deepEqual(taps, [{ x: 100, y: 40 }]);
  assert.equal(result.warningReason, 'target_disabled');
  assert.match(result.hint ?? '', /^The target is disabled/);
  assert.equal('warning' in result, false);
});

test('a disabled control that is not hittable gives the disabled advice, not the selector advice', async () => {
  const device = createInteractionDevice(
    makeSnapshotState([{ ...button(0, 'Save', false), hittable: false }]),
    { platform: 'ios', tap: async () => {} },
  );

  const result: Disclosure = await device.interactions.press(selector('label="Save"'), session);

  assert.equal(result.targetHittable, false);
  assert.equal(result.warningReason, 'target_disabled');
  assert.match(result.hint ?? '', /^The target is disabled/);
  assert.doesNotMatch(result.hint ?? '', /selector/);
});

test.each([
  { name: 'changed', after: 'Saved', reason: undefined },
  { name: 'did not change', after: 'Save', reason: 'target_disabled' },
])('with verify, a screen that $name answers $reason', async ({ after, reason }) => {
  let captures = 0;
  const device = createInteractionDevice(makeSnapshotState([button(0, 'Save', false)]), {
    platform: 'android',
    captureSnapshot: async () => {
      captures += 1;
      return { snapshot: makeSnapshotState([button(0, captures === 1 ? 'Save' : after, false)]) };
    },
    tap: async () => {},
  });

  const result: Disclosure = await device.interactions.press(selector('label="Save"'), {
    ...session,
    verify: true,
  });

  assert.equal(result.warningReason, reason);
  assert.equal(result.hint !== undefined, reason !== undefined);
});

test('a ref plan keeps the disabled hint when another key changed the screen', async () => {
  const keys = (label: string) =>
    makeSnapshotState([button(0, 'Save', false), button(1, label, true)]);
  let taps = 0;
  const device = createInteractionDevice(keys('Cancel'), {
    platform: 'android',
    captureSnapshot: async () => ({ snapshot: keys(taps === 2 ? 'Cancelled' : 'Cancel') }),
    tap: async () => {
      taps += 1;
    },
  });

  const result = await device.interactions.press(ref('@e1'), {
    ...session,
    refs: ['e1', 'e2'],
    verify: true,
  });

  assert.equal(result.evidence?.changedFromBefore, true);
  assert.equal(result.warningReason, 'target_disabled');
});

test('fill on a disabled field adds no warning, because it checks the text itself', async () => {
  const field = { ...button(0, 'Name', false), type: 'android.widget.EditText' };
  const device = createInteractionDevice(makeSnapshotState([field]), {
    platform: 'android',
    fill: async () => {},
  });

  const result: Disclosure = await device.interactions.fill(selector('label="Name"'), 'x', session);

  assert.equal(result.warningReason, undefined);
  assert.equal(result.hint, undefined);
});

test('a ref plan says so when any of its keys is disabled', async () => {
  const { interactions, taps } = screen();

  const result: Disclosure = await interactions.press(ref('@e2'), {
    ...session,
    refs: ['e2', 'e1'],
  });

  assert.equal(taps.length, 2);
  assert.equal(result.warningReason, 'target_disabled');
  assert.match(result.hint ?? '', /^At least one target is disabled/);
});

test.each(['Cancel', 'Help'])(
  'a press on %s, which is not disabled, adds no warning',
  async (label) => {
    const result: Disclosure = await screen().interactions.press(
      selector(`label="${label}"`),
      session,
    );

    assert.equal(result.warningReason, undefined);
    assert.equal(result.hint, undefined);
  },
);

test.each([
  { name: 'Save', target: '@e1', reason: 'target_disabled' },
  { name: 'Cancel', target: '@e2', reason: undefined },
])(
  'a web click on ref $target, which the backend handles, answers $reason',
  async ({ target, reason }) => {
    const clicked: string[] = [];
    // A web snapshot has no rects.
    const { rect: _save, ...save } = button(0, 'Save', false);
    const { rect: _cancel, ...cancel } = button(1, 'Cancel', true);
    const device = createInteractionDevice(makeSnapshotState([save, cancel]), {
      platform: 'web',
      tapTarget: async (_context, backendTarget) => {
        clicked.push(backendTarget.ref);
        return {};
      },
    });

    const result = await device.interactions.click(ref(target), session);

    assert.deepEqual(clicked, [target]);
    assert.equal(result.warningReason, reason);
  },
);
