import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
const baseType = 'XC_kAXXCAttributeElementBaseType';
const frame = 'XC_kAXXCAttributeFrame';
const children = 'XC_kAXXCAttributeChildren';
const label = 'XC_kAXXCAttributeLabel';
const automationType = 'XC_kAXXCAttributeAutomationType';
const traits = 'XC_kAXXCAttributeTraits';

test('the bridge tree becomes one depth-first raw snapshot with viewport evidence', () => {
  const result = decodeSnapshotBridgeTree(
    {
      [application]: 'Application',
      [frame]: { X: 0, Y: 0, Width: 390, Height: 844 },
      [children]: [
        {
          [application]: 'Window',
          [baseType]: 'UIWindow',
          [frame]: { X: 0, Y: 0, Width: 390, Height: 844 },
          [children]: [
            {
              [automationType]: 9,
              [label]: 'Continue',
              XC_kAXXCAttributeCustomActions: ['Reply', 'Archive'],
              [frame]: { X: 20, Y: 700, Width: 120, Height: 48 },
              [children]: [],
            },
          ],
        },
      ],
    },
    { truncated: false },
    limits,
  );

  assert.deepEqual(result.nodes, [
    {
      index: 0,
      type: 'Application',
      role: 'Application',
      rect: { x: 0, y: 0, width: 390, height: 844 },
      depth: 0,
      hittable: false,
    },
    {
      index: 1,
      parentIndex: 0,
      type: 'Window',
      role: 'Window',
      subrole: 'UIWindow',
      rect: { x: 0, y: 0, width: 390, height: 844 },
      depth: 1,
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 1,
      type: 'Button',
      label: 'Continue',
      actions: ['Reply', 'Archive'],
      rect: { x: 20, y: 700, width: 120, height: 48 },
      depth: 2,
      hittable: true,
    },
  ]);
  assert.deepEqual(result.viewport, {
    kind: 'reported',
    rect: { x: 0, y: 0, width: 390, height: 844 },
  });
  assert.equal(result.maxTraversalDepth, 2);
  assert.equal(result.opaqueRemoteElements, 0);
});

test('the bridge reader stamps geometric hittable onto every raw node, matching the runner', () => {
  const traitsWord = (bits: bigint) => bits.toString();
  const button = (text: string, rect: Record<string, number>, traitBits = 1n) => ({
    [automationType]: 9,
    [label]: text,
    [frame]: rect,
    [traits]: traitsWord(traitBits),
    [children]: [],
  });
  const decode = (kids: unknown[]) =>
    decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [frame]: { X: 0, Y: 0, Width: 390, Height: 844 },
        [children]: kids,
      },
      { truncated: false },
      limits,
    ).nodes;
  const hittableOf = (kids: unknown[]) => decode(kids).map((node) => node.hittable);
  const notEnabled = 1n << 8n;

  // A root has no parent to hit through, so it is published not-hittable exactly as the runner does.
  assert.deepEqual(hittableOf([]), [false], 'root is not hittable');
  // On-screen enabled is hittable; the same frame disabled is not; a frame centred below the
  // fold is not, even while enabled. These are the Swift `normalized()` cases pinned in
  // CoordinateSpaceTests.swift, replayed against the bridge reader.
  assert.deepEqual(
    hittableOf([
      button('Continue', { X: 20, Y: 700, Width: 120, Height: 48 }),
      button('Place order', { X: 20, Y: 600, Width: 120, Height: 48 }, 1n | notEnabled),
      button('Offscreen', { X: 20, Y: 2000, Width: 120, Height: 48 }),
    ]),
    [false, true, false, false],
  );

  // Without a reported viewport the reader has no rule input, so it publishes no hittable claim at
  // all rather than guessing — the fold keeps hittability withheld until the runner serves the frame.
  const noViewport = decodeSnapshotBridgeTree(
    {
      [application]: 'Application',
      [children]: [button('Continue', { X: 20, Y: 700, Width: 120, Height: 48 })],
    },
    { truncated: false },
    limits,
  ).nodes;
  assert.deepEqual(
    noViewport.map((node) => node.hittable),
    [undefined, undefined],
    'a missing viewport publishes no hittable claim',
  );
});

test('a root whose frame is the Apple no-box sentinel declares an invalid viewport, not a whole-screen one (#2891)', () => {
  // Every component and extent of this box is finite, so only the shared box guard refuses it. If
  // it were taken as a reported viewport, every node center on the screen would land inside it.
  const sentinel = {
    X: -Number.MAX_VALUE / 2,
    Y: -Number.MAX_VALUE / 2,
    Width: Number.MAX_VALUE,
    Height: Number.MAX_VALUE,
  };
  const result = decodeSnapshotBridgeTree(
    {
      [application]: 'Application',
      [frame]: sentinel,
      [children]: [
        {
          [automationType]: 9,
          [label]: 'Continue',
          [frame]: { X: 20, Y: 700, Width: 120, Height: 48 },
          [children]: [],
        },
      ],
    },
    { truncated: false },
    limits,
  );

  assert.deepEqual(result.viewport, { kind: 'missing', reason: 'invalid' });
  assert.deepEqual(
    result.nodes.map((node) => node.hittable),
    [undefined, undefined],
    'a refused viewport publishes no hittable claim at all',
  );
});

test('the bridge tree counts web-hosted remote leaves that reach the viewport', () => {
  const viewport = { X: 0, Y: 0, Width: 390, Height: 844 };
  const remoteLeaf = (rect?: Record<string, number>) => ({
    [application]: 'AXRemoteElement',
    [baseType]: 'NSObject',
    ...(rect ? { [frame]: rect } : {}),
    [children]: [],
  });
  const decode = (host: Record<string, unknown>, root: Record<string, unknown> = {}) =>
    decodeSnapshotBridgeTree(
      { [application]: 'Application', [frame]: viewport, [children]: [host], ...root },
      { truncated: false },
      limits,
    );
  const webView = (content: Record<string, unknown>) => ({
    [automationType]: 58,
    [frame]: viewport,
    [children]: [
      {
        [automationType]: 58,
        [baseType]: 'WKContentView',
        [frame]: viewport,
        [children]: [content],
      },
    ],
  });

  const opaque = decode(webView(remoteLeaf(viewport)));
  assert.equal(opaque.nodes[2]?.type, 'WebView');
  assert.equal(opaque.nodes[3]?.role, 'AXRemoteElement');
  assert.equal(opaque.opaqueRemoteElements, 1);

  assert.equal(decode(webView(remoteLeaf())).opaqueRemoteElements, 1, 'frameless leaf refuses');
  assert.equal(
    decode(webView(remoteLeaf({ X: 0, Y: 0, Width: 0, Height: 0 }))).opaqueRemoteElements,
    0,
    'zero-area leaf hosts nothing',
  );
  assert.equal(
    decode(webView(remoteLeaf({ X: 0, Y: 2000, Width: 390, Height: 600 }))).opaqueRemoteElements,
    0,
    'off-screen leaf is not on this screen',
  );
  assert.equal(
    decode(webView(remoteLeaf({ X: 0, Y: 2000, Width: 390, Height: 600 })), { [frame]: undefined })
      .opaqueRemoteElements,
    1,
    'without a viewport a positive-area leaf refuses',
  );
  assert.equal(
    decode({ [automationType]: 0, [frame]: viewport, [children]: [remoteLeaf(viewport)] })
      .opaqueRemoteElements,
    0,
    'a remote leaf outside a remote-content host is not classified',
  );
  assert.equal(
    decode(
      webView({
        ...remoteLeaf(viewport),
        [children]: [{ [automationType]: 42, [label]: 'More information', [children]: [] }],
      }),
    ).opaqueRemoteElements,
    0,
    'a crossed boundary is not opaque',
  );
});

test('the bridge tree counts scene-hosted remote leaves that reach the viewport', () => {
  // A share extension presented over Photos on iOS 26, in the shape the bridge captured: the app
  // root reports no type, its window reports the viewport, and the extension's controls live in
  // their own process below the scene-hosting view, where the reader stops at the remote element.
  const viewport = { X: 0, Y: 0, Width: 402, Height: 874 };
  const remoteLeaf = (rect?: Record<string, number>) => ({
    [application]: 'AXRemoteElement',
    [baseType]: 'NSObject',
    ...(rect ? { [frame]: rect } : {}),
    [children]: [],
  });
  const sceneHosted = (content: Record<string, unknown>) => ({
    [application]: '_UISceneHostingView',
    [frame]: viewport,
    [children]: [
      { [application]: '_UIScenePresentationView', [frame]: viewport, [children]: [content] },
    ],
  });
  const decode = (host: Record<string, unknown>) =>
    decodeSnapshotBridgeTree(
      {
        [application]: 'PhotosApplication',
        [baseType]: 'UIApplication',
        [frame]: viewport,
        [children]: [{ [application]: 'UIWindow', [frame]: viewport, [children]: [host] }],
      },
      { truncated: false },
      limits,
    );

  const opaque = decode(sceneHosted(remoteLeaf(viewport)));
  assert.deepEqual(opaque.viewport, {
    kind: 'reported',
    rect: { x: 0, y: 0, width: 402, height: 874 },
  });
  assert.equal(opaque.nodes[2]?.role, '_UISceneHostingView');
  assert.equal(opaque.nodes[4]?.role, 'AXRemoteElement');
  assert.equal(opaque.opaqueRemoteElements, 1);

  assert.equal(decode(sceneHosted(remoteLeaf())).opaqueRemoteElements, 1, 'frameless leaf refuses');
  assert.equal(
    decode(sceneHosted(remoteLeaf({ X: 0, Y: 0, Width: 0, Height: 0 }))).opaqueRemoteElements,
    0,
    'a dismissed extension leaves a zero-area leaf that hosts nothing',
  );
  assert.equal(
    decode(sceneHosted(remoteLeaf({ X: 0, Y: 2000, Width: 402, Height: 874 })))
      .opaqueRemoteElements,
    0,
    'off-screen leaf is not on this screen',
  );
  assert.equal(
    decode(
      sceneHosted({
        ...remoteLeaf(viewport),
        [children]: [{ [automationType]: 9, [label]: 'Enshrine', [children]: [] }],
      }),
    ).opaqueRemoteElements,
    0,
    'a crossed boundary is not opaque',
  );
  assert.equal(
    decode(sceneHosted({ [automationType]: 9, [label]: 'Enshrine', [children]: [] }))
      .opaqueRemoteElements,
    0,
    'a scene-hosting view with ordinary children is not refused',
  );
});

test('the bridge tree reads enabled from the NotEnabled trait', () => {
  const button = (word?: unknown) => ({
    [automationType]: 9,
    [label]: 'Place order',
    [frame]: { X: 20, Y: 700, Width: 120, Height: 48 },
    ...(word === undefined ? {} : { [traits]: word }),
    [children]: [],
  });
  const decode = (word?: unknown) =>
    decodeSnapshotBridgeTree(
      { [application]: 'Application', [children]: [button(word)] },
      { truncated: false },
      limits,
    ).nodes[1];

  const buttonTrait = 1n;
  const notEnabledTrait = 1n << 8n;
  const toggleButtonTrait = 1n << 53n;
  const privateHighTrait = 1n << 60n;
  const word = (traits: bigint) => traits.toString();
  assert.equal(decode(word(buttonTrait))?.enabled, true);
  assert.equal(decode(word(buttonTrait | notEnabledTrait))?.enabled, false);
  assert.equal(decode(word(0n))?.enabled, true);
  assert.equal(decode(word(toggleButtonTrait))?.enabled, true, 'a switch reads past 2^53');
  assert.equal(
    decode(word(toggleButtonTrait | notEnabledTrait))?.enabled,
    false,
    'a disabled switch',
  );
  assert.equal(
    decode(word(privateHighTrait | notEnabledTrait))?.enabled,
    false,
    'a word past double precision keeps bit 8',
  );
  assert.equal(decode(word(privateHighTrait | 255n))?.enabled, true, 'no carry into bit 8');
  assert.equal(decode()?.enabled, undefined, 'no traits word leaves enabled unknown');
  const traitsInvalid = (error: unknown) =>
    error instanceof SnapshotSourceError && error.failureCode === 'traits-invalid';
  assert.throws(() => decode(256), traitsInvalid);
  assert.throws(() => decode('1.5'), traitsInvalid);
  assert.throws(() => decode('-1'), traitsInvalid);
  assert.throws(() => decode(''), traitsInvalid);
});

test('the bridge tree reads selected from the selected trait, matching the XCTest tree', () => {
  const tab = (word?: unknown) => ({
    [automationType]: 9,
    [label]: 'Albums',
    [frame]: { X: 20, Y: 700, Width: 120, Height: 48 },
    ...(word === undefined ? {} : { [traits]: word }),
    [children]: [],
  });
  const decode = (word?: unknown) =>
    decodeSnapshotBridgeTree(
      { [application]: 'Application', [children]: [tab(word)] },
      { truncated: false },
      limits,
    ).nodes[1];
  const selected = (word?: unknown) => decode(word)?.selected;
  const enabled = (word?: unknown) => decode(word)?.enabled;

  const buttonTrait = 1n;
  const selectedTrait = 1n << 3n;
  const privateHighTrait = 1n << 60n;
  const word = (traits: bigint) => traits.toString();
  // Real guest captures from a React Navigation bottom tab bar: the active tab differs from the
  // inactive tabs by exactly bit 3, and the active tab also carries the label. This pins the bit so
  // a producer change cannot silently drop `selected:` matching the way the 0.21.0 bridge did.
  const selectedTabTraits = 8858370057n;
  const inactiveTabTraits = 8858370049n;

  assert.equal(selected(word(buttonTrait | selectedTrait)), true);
  assert.equal(selected(word(selectedTabTraits)), true, 'active tab reports selected');
  assert.equal(selected(word(inactiveTabTraits)), undefined, 'inactive tab omits selected');
  assert.equal(selected(word(buttonTrait)), undefined, 'unselected omits selected');
  assert.equal(selected(word(0n)), undefined, 'no selected bit omits selected');
  assert.equal(
    selected(word(privateHighTrait | selectedTrait)),
    true,
    'a word past double precision keeps bit 3',
  );
  assert.equal(selected(word(privateHighTrait | 7n)), undefined, 'no carry into bit 3');
  assert.equal(selected(), undefined, 'no traits word leaves selected unknown');
  // The two facts are read from one word without interfering: bit 3 is selection, bit 8 is disabled.
  const disabledSelected = word(selectedTabTraits | (1n << 8n));
  assert.equal(selected(disabledSelected), true);
  assert.equal(enabled(disabledSelected), false);
});

test('the bridge tree types a tab-button-trait element as Button, matching the XCTest tree', () => {
  // Real guest words from the iPadOS 27 floating tab bar: each item is a collection-view cell
  // (automation type Cell) that holds an item view (Other). Neither carries the button trait (bit 0);
  // both carry the tab-button trait (bit 28), and the XCTest tree types both nodes Button (#3844).
  const cellTraits = 146297323520n;
  const itemViewTraits = 8858370048n;
  const item = (elementClass: string, type: number, word: bigint, nested: unknown[] = []) => ({
    [application]: elementClass,
    [automationType]: type,
    [label]: 'Catalog',
    [frame]: { X: 287, Y: 36, Width: 93, Height: 36 },
    [traits]: word.toString(),
    [children]: nested,
  });
  const types = (word: (tabTrait: bigint) => bigint) =>
    decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [children]: [
          item('_UIFloatingTabBarItemCell', 75, word(cellTraits), [
            item('_UIFloatingTabBarItemView', 0, word(itemViewTraits)),
          ]),
        ],
      },
      { truncated: false },
      limits,
    )
      .nodes.slice(1)
      .map((node) => node.type);

  assert.deepEqual(
    types((captured) => captured),
    ['Button', 'Button'],
  );
  assert.deepEqual(
    types((captured) => captured & ~(1n << 28n)),
    ['Cell', 'Other'],
    'without the tab-button trait the automation type decides',
  );
});

test('the bridge tree types a text-entry-trait element as a text input, matching the XCTest tree', () => {
  // Real guest word from a Compose Multiplatform 1.12 BasicTextField on iOS 27: automation type
  // Other, with the text-entry (bit 18) and text-area (bit 47) traits. The XCTest tree types it
  // TextView and reports it editable.
  const composeFieldTraits = 140746078552064n;
  const field = (type: number, word: bigint) =>
    decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [children]: [
          {
            [application]: 'AccessibilityElement',
            [baseType]: 'UIAccessibilityElement',
            [automationType]: type,
            [label]: 'Name',
            [frame]: { X: 24, Y: 391, Width: 354, Height: 48 },
            [traits]: word.toString(),
            [children]: [],
          },
        ],
      },
      { truncated: false },
      limits,
    ).nodes[1];

  assert.deepEqual(
    [field(0, composeFieldTraits)?.type, field(0, composeFieldTraits)?.editable],
    ['TextView', true],
  );
  assert.equal(field(0, composeFieldTraits & ~(1n << 47n))?.type, 'TextField');
  assert.equal(field(0, composeFieldTraits | (1n << 24n))?.type, 'SecureTextField');
  assert.equal(field(0, composeFieldTraits | (1n << 10n))?.type, 'SearchField');
  assert.equal(
    field(0, composeFieldTraits & ~(1n << 18n))?.type,
    'Other',
    'without the text-entry trait the automation type decides',
  );
  assert.equal(field(45, composeFieldTraits)?.type, 'SearchField', 'a declared input type is kept');
});

test('the bridge tree reads keyboard focus from the is-editing trait, matching the XCTest tree', () => {
  const editor = (word?: unknown) => ({
    [automationType]: 57,
    [label]: 'Notes',
    [frame]: { X: 16, Y: 184, Width: 370, Height: 150 },
    ...(word === undefined ? {} : { [traits]: word }),
    [children]: [],
  });
  const focused = (word?: unknown) =>
    decodeSnapshotBridgeTree(
      { [application]: 'Application', [children]: [editor(word)] },
      { truncated: false },
      limits,
    ).nodes[1]?.focused;

  // Real guest captures of a SwiftUI TextEditor on an iOS 27 simulator: the word gains exactly
  // bit 21 when the editor takes keyboard focus and loses it when another field takes it.
  const focusedEditorTraits = 140883519602688n;
  const unfocusedEditorTraits = 140883517505536n;
  assert.equal(focusedEditorTraits ^ unfocusedEditorTraits, 1n << 21n);
  assert.equal(focused(focusedEditorTraits.toString()), true);
  assert.equal(focused(unfocusedEditorTraits.toString()), undefined, 'unfocused omits focused');
  assert.equal(focused(), undefined, 'no traits word leaves focused unknown');
});

test('the bridge tree rejects unknown fields, invalid frames, and bounded overflows', () => {
  assert.throws(
    () => decodeSnapshotBridgeTree({ [children]: [], unknown: true }, { truncated: false }, limits),
    /node-contains-unknown-field/,
  );
  const invalid = { [children]: [], XC_kAXXCAttributeCustomActions: [{}] };
  assert.throws(
    () => decodeSnapshotBridgeTree(invalid, { truncated: false }, limits),
    /custom-actions-invalid/,
  );
  assert.throws(
    () =>
      decodeSnapshotBridgeTree(
        { [frame]: { X: 0, Y: 0, Width: -1, Height: 1 }, [children]: [] },
        { truncated: false },
        limits,
      ),
    /frame-invalid/,
  );
  assert.throws(
    () =>
      decodeSnapshotBridgeTree(
        {
          [children]: Array.from({ length: limits.maxNodes + 1 }, () => ({ [children]: [] })),
        },
        { truncated: false },
        limits,
      ),
    /node-limit-exceeded/,
  );
});

test('the bridge tree requires a typed truncation flag', () => {
  assert.throws(
    () => decodeSnapshotBridgeTree({ [children]: [] }, { truncated: 'yes' }, limits),
    /truncated-invalid/,
  );
});

test('a window reporting the app box quarter-turned is counted as an unresolved coordinate space', () => {
  const landscapeKeyboardWindow = {
    [application]: 'Application',
    [baseType]: 'UIRemoteKeyboardWindow',
    [frame]: { X: 0, Y: 0, Width: 402, Height: 874 },
    [children]: [
      {
        [automationType]: 20,
        [label]: 'q',
        [frame]: { X: 154, Y: 77, Width: 45, Height: 72 },
        [children]: [],
      },
    ],
  };
  const appWindow = {
    [application]: 'Application',
    [baseType]: 'UIWindow',
    [frame]: { X: 0, Y: 0, Width: 874, Height: 402 },
    [children]: [],
  };
  const turned = (roots: unknown[]) =>
    decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [frame]: { X: 0, Y: 0, Width: 874, Height: 402 },
        [children]: roots,
      },
      { truncated: false },
      limits,
    ).unresolvedCoordinateSpaceWindows;

  assert.equal(turned([appWindow, landscapeKeyboardWindow]), 1);
  // The shape the runner's own tree reports: the window keeps the app's box and the surface under it
  // carries the turn.
  assert.equal(
    turned([
      {
        [application]: 'Window',
        [baseType]: 'UIRemoteKeyboardWindow',
        [frame]: { X: 0, Y: 0, Width: 874, Height: 402 },
        [children]: [{ ...landscapeKeyboardWindow, [application]: 'Other' }],
      },
    ]),
    1,
  );
  // Deep in the tree, a turned box is content reporting large bounds rather than a hosted surface.
  assert.equal(
    turned([
      {
        [application]: 'Window',
        [frame]: { X: 0, Y: 0, Width: 874, Height: 402 },
        [children]: [
          {
            [application]: 'Group',
            [frame]: { X: 0, Y: 0, Width: 874, Height: 402 },
            [children]: [{ ...landscapeKeyboardWindow, [application]: 'Group' }],
          },
        ],
      },
    ]),
    0,
  );
  assert.equal(turned([appWindow]), 0);
  // Reading the turned window as the app frame flags the app's own window instead: the turned node
  // matches its own frame exactly, and the app window becomes the turned one. An unexpected root order
  // still refuses rather than publishing a screen in two spaces.
  assert.equal(
    decodeSnapshotBridgeTree(
      [{ ...landscapeKeyboardWindow, [children]: [] }, appWindow],
      { truncated: false },
      limits,
    ).unresolvedCoordinateSpaceWindows,
    1,
  );
  // Portrait: the two spaces coincide, and a square app frame cannot be told from its own turn.
  assert.equal(
    decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [frame]: { X: 0, Y: 0, Width: 402, Height: 874 },
        [children]: [
          { ...landscapeKeyboardWindow, [frame]: { X: 0, Y: 0, Width: 402, Height: 874 } },
        ],
      },
      { truncated: false },
      limits,
    ).unresolvedCoordinateSpaceWindows,
    0,
  );
  assert.equal(
    decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [frame]: { X: 0, Y: 0, Width: 402, Height: 402 },
        [children]: [
          { ...landscapeKeyboardWindow, [frame]: { X: 0, Y: 0, Width: 402, Height: 402 } },
        ],
      },
      { truncated: false },
      limits,
    ).unresolvedCoordinateSpaceWindows,
    0,
  );
});

test('the bridge tree carries a text field placeholder and omits an empty one', () => {
  const field = (placeholder?: unknown) => ({
    [application]: 'UITextField',
    [frame]: { X: 16, Y: 200, Width: 370, Height: 44 },
    XC_kAXXCAttributeValue: 'Ada Lovelace',
    ...(placeholder === undefined ? {} : { XC_kAXXCAttributePlaceholderValue: placeholder }),
    [children]: [],
  });
  const decode = (placeholder?: unknown) =>
    decodeSnapshotBridgeTree(
      { [application]: 'Application', [children]: [field(placeholder)] },
      { truncated: false },
      limits,
    ).nodes[1];

  const filled = decode('Type your name');
  assert.equal(filled?.placeholder, 'Type your name');
  assert.equal(filled?.value, 'Ada Lovelace', 'the value and the placeholder are separate facts');
  assert.equal(decode('')?.placeholder, undefined, 'no placeholder reads as none, not as ""');
  assert.equal(
    decode('  ')?.placeholder,
    undefined,
    'a whitespace placeholder is none, as on the runner',
  );
  assert.equal(decode()?.placeholder, undefined, 'an unread fact stays unknown');
});

test('the bridge tree publishes whether a dimming view takes touches', () => {
  const dimming = (enabled?: unknown) => ({
    [application]: 'UIDimmingView',
    [frame]: { X: -390, Y: -844, Width: 1170, Height: 2532 },
    ...(enabled === undefined ? {} : { XC_kAXXCAttributeIsUserInteractionEnabled: enabled }),
    [children]: [],
  });
  const decode = (enabled?: unknown) =>
    decodeSnapshotBridgeTree(
      { [application]: 'Application', [children]: [dimming(enabled)] },
      { truncated: false },
      limits,
    ).nodes[1];

  assert.equal(decode(true)?.userInteractionEnabled, true);
  assert.equal(decode(false)?.userInteractionEnabled, false, 'a sheet at an undimmed detent');
  assert.equal(decode()?.userInteractionEnabled, undefined, 'an unread fact stays unknown');
  assert.throws(
    () => decode(1),
    (error: unknown) =>
      error instanceof SnapshotSourceError && error.failureCode === 'user-interaction-invalid',
  );
});

test('bridge RN class values carry shared semantics while native class evidence survives', () => {
  const result = decodeSnapshotBridgeTree(
    {
      [application]: 'RCTViewComponentView',
      [automationType]: 1,
      XC_kAXXCAttributeValue: 'checkbox, mixed, expanded',
      [children]: [],
    },
    { truncated: false },
    limits,
  );
  assert.equal(result.nodes[0]?.role, 'RCTViewComponentView');
  assert.equal(result.nodes[0]?.checked, undefined);
  assert.deepEqual(result.nodes[0]?.iosValueSemantics, {
    source: 'react-native-ios-value-heuristic',
    encoding: 'en',
    role: 'checkbox',
    checked: 'mixed',
    expanded: true,
  });
});

test('the AX bridge publishes native switch and text entry facts without inventing unknown states', () => {
  const tree = decodeSnapshotBridgeTree(
    {
      [application]: 'Application',
      [children]: [
        { [automationType]: 40, XC_kAXXCAttributeValue: 0, [children]: [] },
        { [automationType]: 50, [traits]: '0', [children]: [] },
        { [automationType]: 49, [traits]: '256', [children]: [] },
        { [automationType]: 40, [children]: [] },
      ],
    },
    { truncated: false },
    limits,
  ).nodes;
  assert.equal(tree[1]!.checked, false);
  assert.deepEqual([tree[2]!.editable, tree[2]!.password], [true, true]);
  assert.deepEqual([tree[3]!.enabled, tree[3]!.editable, tree[3]!.password], [false, true, false]);
  assert.equal(tree[4]!.checked, undefined);
});

/**
 * The presented-surface rule reads Sheet, Drawer, Alert and Dialog as positive evidence and derives the
 * `Element(<n>)` spelling from the same numbers (#3565). Those numbers are the name table above, and the
 * rule lives in capture-kit below this package, so nothing imports across that boundary. This decodes
 * each raw value the way a real capture does and holds the published name against the golden table both
 * classifier parity tests read, so a renumbering that leaves the rule behind fails at the owner.
 */
test('the element-type names the presented-surface rule reads are the ones this table publishes', () => {
  const fixture = path.resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    '..',
    'contracts',
    'fixtures',
    'ios-presented-surface.json',
  );
  const { presentingElementTypes } = JSON.parse(fs.readFileSync(fixture, 'utf8')).vocabulary as {
    presentingElementTypes: Array<{ name: string; elementType: number }>;
  };
  assert.ok(presentingElementTypes.length > 0);

  for (const { name, elementType: rawValue } of presentingElementTypes) {
    const decoded = decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [frame]: { X: 0, Y: 0, Width: 390, Height: 844 },
        [children]: [{ [automationType]: rawValue, [children]: [] }],
      },
      { truncated: false },
      limits,
    );

    assert.equal(decoded.nodes[1]?.type, name, `raw element type ${rawValue}`);
  }
});

/**
 * The shared element-type table `contracts/fixtures/ios-element-type-names.json` is what both iOS
 * producers read for a node's `type` (#4657). This is the bridge's half of that tie: it decodes every
 * raw value the way a real capture does and holds the published name against the table. The runner's
 * half is `RunnerTests+ElementTypeNamesTests`, so a rename that reaches one producer and not the
 * other fails on the side that moved.
 */
test('the bridge names every raw value the shared element-type table names', () => {
  const table = JSON.parse(
    fs.readFileSync(
      path.resolve(
        import.meta.dirname,
        '..',
        '..',
        '..',
        '..',
        'contracts',
        'fixtures',
        'ios-element-type-names.json',
      ),
      'utf8',
    ),
  ) as { types: Array<{ rawValue: number; name: string }> };
  assert.ok(table.types.length > 0);

  for (const { rawValue, name } of table.types) {
    const decoded = decodeSnapshotBridgeTree(
      {
        [application]: 'Application',
        [frame]: { X: 0, Y: 0, Width: 390, Height: 844 },
        [children]: [{ [automationType]: rawValue, [children]: [] }],
      },
      { truncated: false },
      limits,
    );

    assert.equal(decoded.nodes[1]?.type, name, `raw element type ${rawValue}`);
  }
});

const traitClassification = JSON.parse(
  fs.readFileSync(
    new URL('../../../../contracts/fixtures/ios-trait-classification.json', import.meta.url),
    'utf8',
  ),
) as {
  cases: Array<{
    name: string;
    applicability: { bridge: string; limrun: string; runner: string };
    bridge: {
      basis: 'captured' | 'rule';
      input: { automationType: number; traits: string };
      expected: Record<string, string | boolean>;
    };
    limrun?: { basis: string; fact: string; seam: string };
  }>;
};

test('trait corpus declares producer input provenance and applicability', () => {
  assert.ok(traitClassification.cases.length > 0);
  assert.deepEqual(
    new Set(traitClassification.cases.flatMap((row) => (row.limrun ? [row.limrun.seam] : []))),
    new Set(['tab', 'selection', 'focus']),
  );
  for (const row of traitClassification.cases) {
    assert.equal(row.applicability.bridge, 'applicable', row.name);
    assert.equal(row.applicability.runner, 'not-applicable', row.name);
    assert.equal(row.applicability.limrun, row.limrun ? 'applicable' : 'not-applicable', row.name);
    assert.ok(['captured', 'rule'].includes(row.bridge.basis), row.name);
    if (row.limrun) {
      assert.equal(row.limrun.basis, 'rule', row.name);
      assert.ok(row.limrun.fact.length > 0, row.name);
    }
  }
});

for (const row of traitClassification.cases) {
  test(`bridge trait ${row.bridge.basis} input: ${row.name}`, () => {
    const node = decodeSnapshotBridgeTree(
      {
        [automationType]: row.bridge.input.automationType,
        [traits]: row.bridge.input.traits,
        [children]: [],
      },
      { truncated: false },
      limits,
    ).nodes[0]!;
    const actual = Object.fromEntries(
      (['type', 'editable', 'password', 'selected', 'focused'] as const).flatMap((key) =>
        node[key] === undefined ? [] : [[key, node[key]]],
      ),
    );
    assert.deepEqual(actual, row.bridge.expected, row.name);
  });
}

test('visiblePoint is decoded and published on the probed control', () => {
  const result = decodeSnapshotBridgeTree(
    {
      [application]: 'Application',
      [frame]: { X: 0, Y: 0, Width: 390, Height: 844 },
      [children]: [
        {
          [automationType]: 46,
          [frame]: { X: 20, Y: 100, Width: 300, Height: 60 },
          [children]: [
            {
              [automationType]: 9,
              [label]: 'Below',
              [frame]: { X: 30, Y: 180, Width: 200, Height: 40 },
              XC_kAXXCAttributeVisiblePoint: { X: 130, Y: 200 },
              [children]: [],
            },
            {
              [automationType]: 9,
              [label]: 'Unprobed',
              [frame]: { X: 30, Y: 260, Width: 200, Height: 40 },
              [children]: [],
            },
          ],
        },
      ],
    },
    { truncated: false },
    limits,
  );
  assert.deepEqual(result.nodes[2]?.visiblePoint, { x: 130, y: 200 });
  assert.equal(result.nodes[3]?.visiblePoint, undefined);
});

test('WebContent keeps its process and maps either measured WebKit coordinate space once', () => {
  const viewport = { X: 0, Y: 0, Width: 402, Height: 874 };
  const host = { X: 0, Y: 130, Width: 402, Height: 614 };
  const decode = (
    y: number,
    pid: unknown = 73,
    parent = 'WKContentView',
    nested = false,
    screen = false,
    buttonType = 1,
    fieldLabel?: string,
  ) => {
    const button = {
      [application]: nested ? 'AXRemoteElement' : 'WebAccessibilityObjectWrapper',
      [automationType]: buttonType,
      ...(fieldLabel ? { [label]: fieldLabel } : {}),
      [frame]: { X: 8, Y: y + 68, Width: 86, Height: 21 },
      [children]: [],
    };
    const wrapper = {
      [application]: 'WebAccessibilityObjectWrapper',
      [frame]: { ...host, Y: y },
      [children]: [button],
    };
    const page = { [application]: 'WKAccessibilityWebPageObject', [children]: [wrapper] };
    const leaf = {
      [application]: 'AXRemoteElement',
      [frame]: host,
      webContentPid: pid,
      ...(screen ? { webScreenCoordinates: true } : {}),
      [children]: [page],
    };
    const content = {
      [application]: parent,
      [automationType]: 58,
      [frame]: host,
      [children]: [leaf],
    };
    const window = {
      [application]: 'Window',
      [baseType]: 'UIWindow',
      [frame]: viewport,
      [children]: [content],
    };
    return decodeSnapshotBridgeTree(
      { [application]: 'Application', [frame]: viewport, [children]: [window] },
      { truncated: false },
      limits,
    );
  };
  for (const y of [0, 130]) {
    const result = decode(y);
    assert.equal(result.opaqueRemoteElements, 0);
    assert.equal(result.nodes[2]?.pid, undefined);
    assert.equal(result.nodes.at(-1)?.pid, 73);
    assert.equal(result.nodes.at(-1)?.rect?.y, 198);
    assert.equal(result.nodes.at(-1)?.hittable, false);
  }
  for (const [type, name, hittable] of [
    [49, 'Name', true],
    [49, undefined, false],
    [50, 'Password', true],
    [52, 'Notes', true],
    [52, undefined, false],
  ] as const) {
    const field = decode(130, 73, 'WKContentView', false, false, type, name).nodes.at(-1);
    assert.equal(field?.hittable, hittable);
  }
  for (const type of [9, 42]) {
    const control = decode(130, 73, 'WKContentView', false, false, type).nodes.at(-1);
    assert.equal(control?.type, type === 9 ? 'Button' : 'Link');
    assert.equal(control?.hittable, true);
    assert.equal(
      decode(-400, 73, 'WKContentView', false, true, type).nodes.at(-1)?.hittable,
      false,
    );
  }
  for (const pid of [0, -5, 2.1, '73', null])
    assert.throws(() => decode(0, pid), SnapshotSourceError);
  assert.throws(() => decode(50), SnapshotSourceError);
  assert.equal(decode(50, 73, 'WKContentView', false, true).nodes.at(-1)?.rect?.y, 118);
  assert.throws(() => decode(0, 73, '_UISceneHostingView'), SnapshotSourceError);
  assert.throws(() => decode(0, 73, 'WKContentView', true), SnapshotSourceError);
  viewport.Height = 0;
  const invalidViewport = decode(130, 73, 'WKContentView', false, false, 9);
  assert.equal(invalidViewport.viewport.kind, 'missing');
  assert.equal(invalidViewport.nodes.at(-1)?.hittable, undefined);
});
