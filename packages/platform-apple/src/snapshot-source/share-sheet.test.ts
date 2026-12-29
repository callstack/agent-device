import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SnapshotSourceError } from '@agent-device/capture-kit/snapshot-source-channel';
import { decodeSnapshotBridgeTree } from './tree.ts';
import type { SnapshotSourceLimits } from './types.ts';

const limits: SnapshotSourceLimits = {
  maxRequestBytes: 1024,
  maxResponseBytes: 4096,
  maxNodes: 20,
  maxTraversalDepth: 10,
  maxDurationMs: 1000,
};

const application = 'XC_kAXXCAttributeElementType';
const frame = 'XC_kAXXCAttributeFrame';
const children = 'XC_kAXXCAttributeChildren';
const label = 'XC_kAXXCAttributeLabel';

test('share sheets require a verified scene, local coordinates and a selector press for input', () => {
  const box = { X: 9, Y: 501, Width: 384, Height: 364 };
  const decode = (
    options: {
      pid?: number;
      title?: string;
      apps?: string[];
      panel?: { pid?: number; id?: string; compact?: boolean };
      id?: string;
      x?: number;
      proof?: boolean;
      truncated?: boolean;
      nested?: boolean;
    } = {},
  ) => {
    const wrap = (name: string, child: unknown, props = {}) => ({
      [application]: name,
      [children]: [child],
      ...props,
    });
    const action = {
      [application]: options.nested ? 'AXRemoteElement' : 'UIActivityActionHorizontalCell',
      [label]: options.title ?? 'Copy',
      XC_kAXXCAttributeIdentifier: 'actionGroupCell',
      [frame]: { X: 20, Y: 230, Width: 82, Height: 100 },
      [children]: [],
    };
    const root = wrap('UITransitionView', action, { [frame]: { ...box, X: options.x ?? 0, Y: 0 } });
    if (options.apps)
      root[children] = options.apps.map((name, i) => ({
        ...action,
        [application]: 'UIShareGroupActivityCell',
        XC_kAXXCAttributeIdentifier: 'shareCell',
        [label]: name,
        [frame]: { ...action[frame], X: 20 + 90 * i },
      }));
    const leaf = wrap('AXRemoteElement', root, { [frame]: box, sharingPid: options.pid ?? 73 });
    const scene = wrap('_UISceneHostingView', wrap('_UIScenePresentationView', leaf));
    const container = wrap('UIView', scene, {
      XC_kAXXCAttributeIdentifier: options.id ?? 'ShareSheet.RemoteContainerView',
    });
    const screen = { X: 0, Y: 0, Width: 402, Height: 874 };
    const app = wrap('Application', container, { [frame]: screen });
    if (options.panel) {
      const area = options.panel.compact ? box : screen;
      const done = {
        ...action,
        [application]: '_UIButtonBarButton',
        [label]: 'Done',
        XC_kAXXCAttributeIdentifier: undefined,
        [frame]: { X: 20, Y: 82, Width: 36, Height: 36 },
      };
      const bar = wrap('UINavigationBar', done, { XC_kAXXCAttributeIdentifier: 'Apps' });
      const panel = wrap('UILayoutContainerView', bar, {
        XC_kAXXCAttributeIdentifier: options.panel.id ?? 'ShareSheet.EditAppsView',
      });
      const transition = wrap('UITransitionView', panel, { [frame]: { ...area, X: 0, Y: 0 } });
      const remote = wrap('AXRemoteElement', transition, {
        [frame]: area,
        sharingPid: options.panel.pid ?? 73,
      });
      app[children].push({
        ...container,
        [children]: [wrap('_UISceneHostingView', wrap('_UIScenePresentationView', remote))],
      });
    }
    return decodeSnapshotBridgeTree(
      app,
      { truncated: options.truncated ?? false, refuseShareSheet: options.proof ?? false },
      limits,
    );
  };
  const { nodes } = decode();
  assert.equal(nodes.at(-1)?.pid, 73);
  assert.deepEqual(nodes.at(-1)?.rect, { x: 29, y: 731, width: 82, height: 100 });
  assert.deepEqual(
    nodes.filter((n) => n.hittable).map((n) => n.label),
    ['Copy'],
  );
  assert.ok(decode({ title: 'Send' }).nodes.every((n) => n.hittable === false));
  const targets = (apps: string[]) =>
    decode({ apps })
      .nodes.filter((n) => n.hittable)
      .map((n) => n.label);
  assert.deepEqual(targets(['Reminders', 'More']), ['More']);
  assert.deepEqual(targets(['More', 'Reminders']), []);
  assert.deepEqual(targets(['More', 'More']), []);
  assert.deepEqual(targets(['Copy', 'Reminders']), []);
  assert.deepEqual(
    decode({ panel: {} })
      .nodes.filter((n) => n.hittable)
      .map((n) => n.label),
    ['Done'],
  );
  for (const options of [
    { panel: { pid: 74 } },
    { panel: { id: 'another-view' } },
    { panel: { compact: true } },
    { pid: 0 },
    { id: 'other' },
    { x: 9 },
    { proof: true },
    { truncated: true },
    { nested: true },
  ])
    assert.throws(() => decode(options), SnapshotSourceError);
});
