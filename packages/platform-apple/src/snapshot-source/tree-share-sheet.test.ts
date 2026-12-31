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
      files?: {
        pid?: number;
        back?: boolean;
        noField?: boolean;
        wrongBar?: boolean;
        alone?: boolean;
      };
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
    function addFiles(f: NonNullable<typeof options.files>) {
      const button = {
        ...action,
        [application]: f.back ? 'UIAccessibilityBackButtonElement' : '_UIButtonBarButton',
        [label]: f.back ? 'Browse' : 'Cancel',
        XC_kAXXCAttributeIdentifier: f.back ? 'BackButton' : undefined,
      };
      const bar = wrap('DocumentManagerExecutables.DOCNavigationBar', button, {
        XC_kAXXCAttributeIdentifier: f.wrongBar
          ? 'other'
          : 'FullDocumentManagerViewControllerNavigationBar',
      });
      bar[children].push({
        ...button,
        [label]: 'Save',
        XC_kAXXCAttributeIdentifier: 'DOCPicker.actionButton',
      });
      const transition = wrap('UITransitionView', bar, { [frame]: { ...screen, Height: 812 } });
      if (!f.noField)
        transition[children].push({
          ...action,
          XC_kAXXCAttributeIdentifier: 'DOCPicker.filenameTextField',
        });
      const remote = wrap('AXRemoteElement', transition, {
        [frame]: { ...screen, Y: 62, Height: 812 },
        filesPid: f.pid ?? 74,
      });
      if (f.alone) app[children].length = 0;
      app[children].push(
        wrap('UIView', wrap('_UISceneHostingView', wrap('_UIScenePresentationView', remote))),
      );
    }
    if (options.files) addFiles(options.files);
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
  for (const back of [false, true]) {
    const files = decode({ files: { back } }).nodes.filter((n) => n.hittable);
    assert.deepEqual(
      files.map((n) => [n.pid, n.label, n.rect?.y]),
      [[74, back ? 'Browse' : 'Cancel', 292]],
    );
  }
  assert.equal(decode({ title: 'Save to Files' }).nodes.at(-1)?.hittable, true);
  for (const options of [
    { files: { pid: 73 } },
    { files: { wrongBar: true } },
    { files: { noField: true } },
    { files: { alone: true } },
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

test('standalone document picker requires a verified full-screen scene and scopes tabs to the picker bar', () => {
  const screen = { X: 0, Y: 0, Width: 402, Height: 874 };
  const id = 'XC_kAXXCAttributeIdentifier';
  const node = (role: string, props: Record<string, unknown> = {}, items: unknown[] = []) => ({
    [application]: role,
    [frame]: screen,
    [children]: items,
    ...props,
  });
  const button = (name: string) => node('_UITabButton', { [label]: name });
  const read = (scale = 2, width = 402, tabs = 'DOC.browsingModeTabBar', extra = {}) => {
    const bar = node(
      'DocumentManagerExecutables.DOCNavigationBar',
      { [id]: 'FullDocumentManagerViewControllerNavigationBar' },
      [
        node('_UIButtonBarButton', { [label]: 'Cancel' }),
        node('_UIButtonBarButton', { [label]: 'More' }),
      ],
    );
    const tabBar = node('UITabBar', { [id]: tabs }, [
      button('Recents'),
      button('Shared'),
      button('Browse'),
      button('Other'),
    ]);
    const transition = node('UITransitionView', { [frame]: { ...screen, Width: width } }, [
      bar,
      tabBar,
      button('Recents'),
      node('UIDocument', { [label]: 'Example' }),
    ]);
    const remote = node(
      'AXRemoteElement',
      { pickerPid: 74, [frame]: { ...screen, Width: 402 * scale, Height: 874 * scale }, ...extra },
      [transition],
    );
    const host = node('_UISceneHostingView', {}, [node('_UIScenePresentationView', {}, [remote])]);
    return decodeSnapshotBridgeTree(
      node('Application', {}, [
        node('UIView', {}, [host]),
        node('DOCRemoteBarButtonTrackingView', { [label]: 'Cancel' }),
      ]),
      { truncated: false },
      limits,
    ).nodes;
  };
  for (const scale of [1, 2]) {
    const nodes = read(scale);
    assert.deepEqual(nodes.find((n) => n.role === 'AXRemoteElement')?.rect, {
      x: 0,
      y: 0,
      width: 402,
      height: 874,
    });
    assert.deepEqual(
      nodes.filter((n) => n.hittable).map((n) => [n.pid, n.label]),
      [
        [74, 'Cancel'],
        [74, 'Recents'],
        [74, 'Shared'],
        [74, 'Browse'],
      ],
    );
  }
  assert.throws(() => read(1.5), SnapshotSourceError);
  assert.throws(() => read(2, 401), SnapshotSourceError);
  assert.throws(() => read(2, 402, 'another-tab-bar'), SnapshotSourceError);
  assert.throws(() => read(2, 402, undefined, { filesPid: 75 }), SnapshotSourceError);
});
