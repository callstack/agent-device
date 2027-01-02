import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentDeviceBackend } from '@agent-device/contracts/backend';
import { ref, selector } from './selector-read-utils.ts';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { createAgentDevice } from '../../../runtime.ts';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import type { Point } from '@agent-device/kernel/snapshot';
import type { SnapshotState } from '@agent-device/contracts/snapshot-model';
import { summarizeAxEvidence } from '@agent-device/capture-kit/snapshot-evidence';
import { AppError } from '@agent-device/kernel/errors';
import { iosSystemSurfaceDisclosure } from '@agent-device/contracts/ios-system-surface';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import {
  coveredByTabBarSnapshot,
  createInteractionDevice,
  fillableSnapshot,
  nonHittableCellSnapshot,
  offscreenDrawerSnapshot,
  selectorSnapshot,
} from './__tests__/test-utils/index.ts';
import { createMemorySessionStore } from '../../../command-runtime/runtime-factory.ts';

test('runtime click taps an explicit point without requiring a snapshot', async () => {
  const calls: Array<{ point: Point; count?: number }> = [];
  const device = createInteractionDevice(selectorSnapshot(), {
    tap: async (_context, point, options) => {
      calls.push({ point, count: options?.count });
    },
  });

  const result = await device.interactions.click({ kind: 'point', x: 10, y: 20 }, { count: 2 });

  assert.deepEqual(calls, [{ point: { x: 10, y: 20 }, count: 2 }]);
  assert.deepEqual(result, { kind: 'point', point: { x: 10, y: 20 } });
});

test('runtime click with verify captures a baseline for point targets and reports evidence', async () => {
  let captureCount = 0;
  const device = createInteractionDevice(selectorSnapshot(), {
    captureSnapshot: async () => {
      captureCount += 1;
      if (captureCount === 1) return { snapshot: selectorSnapshot() };
      return { snapshot: makeSnapshotState([]) };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.click(
    { kind: 'point', x: 10, y: 20 },
    { session: 'default', verify: true },
  );

  assert.equal(result.kind, 'point');
  assert.ok(result.evidence);
  assert.equal(result.evidence?.changedFromBefore, true);
  assert.equal(result.evidence?.nodeCount, 0);
  assert.equal(captureCount, 2);
});

test('runtime click with verify reports unchanged evidence for a matching point baseline', async () => {
  const device = createInteractionDevice(selectorSnapshot(), {
    captureSnapshot: async () => ({ snapshot: selectorSnapshot() }),
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.click(
    { kind: 'point', x: 10, y: 20 },
    { session: 'default', verify: true },
  );

  assert.equal(result.kind, 'point');
  assert.ok(result.evidence);
  assert.equal(result.evidence?.changedFromBefore, false);
});

test('runtime click with verify omits changedFromBefore when the baseline capture fails', async () => {
  let captureCount = 0;
  const device = createInteractionDevice(selectorSnapshot(), {
    captureSnapshot: async () => {
      captureCount += 1;
      // Capture 1 = the pre-action baseline request, which fails on a
      // tree-blind surface. Capture 2 = the post-action verify capture.
      if (captureCount === 1) throw new Error('interactive capture unavailable');
      return { snapshot: selectorSnapshot() };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.click(
    { kind: 'point', x: 10, y: 20 },
    { session: 'default', verify: true },
  );

  assert.equal(result.kind, 'point');
  assert.ok(result.evidence);
  // No baseline, no claim: the evidence must not read as an unchanged screen,
  // because "nothing changed" and "nothing was compared" are different facts
  // and the second must not launder the first past a caller watching for a
  // coordinate tap that landed on nothing.
  assert.equal('changedFromBefore' in (result.evidence ?? {}), false);
  assert.equal(typeof result.evidence?.digest, 'string');
  assert.equal(captureCount, 2);
});

test('runtime click with verify skips the native ref fast path so evidence can be captured', async () => {
  const calls: string[] = [];
  let captureCount = 0;
  const device = createInteractionDevice(selectorSnapshot(), {
    platform: 'web',
    captureSnapshot: async () => {
      captureCount += 1;
      return { snapshot: selectorSnapshot() };
    },
    tapTarget: async (_context, target) => {
      calls.push(target.ref);
      return { ref: target.ref.replace(/^@/, '') };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.click(ref('@e1'), {
    session: 'default',
    verify: true,
  });

  assert.deepEqual(calls, []);
  assert.equal(result.kind, 'ref');
  assert.ok(result.evidence);
  assert.ok(captureCount >= 1);
});

test('runtime click uses backend ref primitive without resolving snapshot geometry', async () => {
  const calls: string[] = [];
  const device = createInteractionDevice(selectorSnapshot(), {
    platform: 'web',
    captureSnapshot: async () => {
      throw new Error('native ref click should not capture a snapshot');
    },
    tapTarget: async (_context, target) => {
      calls.push(target.ref);
      return { ref: target.ref.replace(/^@/, '') };
    },
  });

  const result = await device.interactions.click(ref('@e2'), { session: 'default' });

  assert.deepEqual(calls, ['@e2']);
  assert.equal(result.kind, 'ref');
  assert.deepEqual(result.target, { kind: 'ref', ref: '@e2' });
  assert.equal(result.point, undefined);
  assert.equal(result.node, undefined);
  assert.deepEqual(result.backendResult, { ref: 'e2' });
});

test('runtime fill uses backend ref primitive without resolving snapshot geometry', async () => {
  const calls: Array<{ ref: string; text: string; delayMs?: number }> = [];
  const device = createInteractionDevice(fillableSnapshot(), {
    platform: 'web',
    captureSnapshot: async () => {
      throw new Error('native ref fill should not capture a snapshot');
    },
    fillTarget: async (_context, target, text, options) => {
      calls.push({ ref: target.ref, text, delayMs: options?.delayMs });
      return { ref: target.ref.replace(/^@/, ''), text };
    },
  });

  const result = await device.interactions.fill(ref('@e1'), 'hello', {
    session: 'default',
    delayMs: 25,
  });

  assert.deepEqual(calls, [{ ref: '@e1', text: 'hello', delayMs: 25 }]);
  assert.equal(result.kind, 'ref');
  assert.equal(result.point, undefined);
  // ADR 0012 decision 3: the preflight's guard lookup supplies the
  // record-time evidence node on the runtime result.
  assert.equal(result.node?.ref, 'e1');
  assert.ok(Array.isArray(result.preAction?.nodes));
  assert.deepEqual(result.target, { kind: 'ref', ref: '@e1' });
  assert.equal(result.text, 'hello');
  assert.deepEqual(result.backendResult, { ref: 'e1', text: 'hello' });
});

test('native ref click preflight refuses an off-screen ref without calling the backend', async () => {
  // Closed-drawer shape (ADR 0011): the stored session snapshot already holds
  // the node, so the fast path must refuse it with the runtime path's exact
  // offscreen_ref shape instead of letting the backend silently "succeed".
  const calls: string[] = [];
  const device = createInteractionDevice(offscreenDrawerSnapshot(), {
    platform: 'web',
    captureSnapshot: async () => {
      throw new Error('native ref preflight must not capture a snapshot');
    },
    tapTarget: async (_context, target) => {
      calls.push(target.ref);
      return {};
    },
  });

  await assert.rejects(
    () => device.interactions.click(ref('@e2'), { session: 'default' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Ref @e2 is off-screen and not safe to click/);
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'offscreen_ref');
      assert.equal(details?.ref, 'e2');
      // #1366: closed drawer sits left of the viewport -> `scroll left`, selector-first.
      assert.equal(details?.scrollDirection, 'left');
      assert.match(String(details?.hint), /scroll left/i);
      assert.match(String(details?.hint), /selector/i);
      return true;
    },
  );
  assert.deepEqual(calls, []);
});

test('native ref fill preflight refuses an off-screen ref without calling the backend', async () => {
  const calls: string[] = [];
  const device = createInteractionDevice(offscreenDrawerSnapshot(), {
    platform: 'web',
    captureSnapshot: async () => {
      throw new Error('native ref preflight must not capture a snapshot');
    },
    fillTarget: async (_context, target) => {
      calls.push(target.ref);
      return {};
    },
  });

  await assert.rejects(
    () => device.interactions.fill(ref('@e2'), 'hello', { session: 'default' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Ref @e2 is off-screen and not safe to fill/);
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'offscreen_ref');
      return true;
    },
  );
  assert.deepEqual(calls, []);
});

test('native ref click preflight refuses a covered ref without calling the backend', async () => {
  const calls: string[] = [];
  const device = createInteractionDevice(coveredByTabBarSnapshot(), {
    platform: 'web',
    captureSnapshot: async () => {
      throw new Error('native ref preflight must not capture a snapshot');
    },
    tapTarget: async (_context, target) => {
      calls.push(target.ref);
      return {};
    },
  });

  await assert.rejects(
    () => device.interactions.click(ref('@e2'), { session: 'default' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      // Same shape as the runtime path's buildCoveredInteractionError.
      assert.match(error.message, /Ref @e2 is covered by another visible element/);
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.ref, '@e2');
      assert.equal(details?.interactionBlocked, 'covered');
      return true;
    },
  );
  assert.deepEqual(calls, []);
});

test('native ref click preflight annotates non-hittable targets but still calls the backend', async () => {
  const calls: string[] = [];
  const device = createInteractionDevice(nonHittableCellSnapshot(), {
    platform: 'web',
    captureSnapshot: async () => {
      throw new Error('native ref preflight must not capture a snapshot');
    },
    tapTarget: async (_context, target) => {
      calls.push(target.ref);
      return { ref: target.ref.replace(/^@/, '') };
    },
  });

  const result = await device.interactions.click(ref('@e2'), { session: 'default' });

  // Annotation only: the backend still acts on the ref (no promotion on the
  // fast path), and the result carries the same targetHittable/hint fields
  // the runtime path attaches.
  assert.deepEqual(calls, ['@e2']);
  assert.equal(result.kind, 'ref');
  assert.equal(result.targetHittable, false);
  assert.match(result.hint ?? '', /hittable: false/);
  assert.deepEqual(result.backendResult, { ref: 'e2' });
});

test('native ref fast path proceeds untouched when the session has no snapshot', async () => {
  const calls: string[] = [];
  const device = createAgentDevice({
    backend: {
      platform: 'web',
      captureSnapshot: async () => {
        throw new Error('native ref preflight must not capture a snapshot');
      },
      tap: async () => {},
      tapTarget: async (_context, target) => {
        calls.push(target.ref);
        return { ref: target.ref.replace(/^@/, '') };
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
  });

  const result = await device.interactions.click(ref('@e2'), { session: 'default' });

  assert.deepEqual(calls, ['@e2']);
  assert.equal(result.kind, 'ref');
  assert.equal(result.targetHittable, undefined);
  assert.equal(result.hint, undefined);
  assert.deepEqual(result.backendResult, { ref: 'e2' });
});

test('runtime interactions pass runtime signal to backend primitives', async () => {
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      tap: async (context) => {
        signal = context.signal;
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    policy: localCommandPolicy(),
    signal: controller.signal,
  });

  await device.interactions.click({ kind: 'point', x: 1, y: 2 });

  assert.equal(signal, controller.signal);
});

test('runtime press with verify drops the non-hittable hint when evidence proves a change', async () => {
  let captureCount = 0;
  const nonHittableSnapshot = () =>
    makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Button',
        label: 'Continue',
        rect: { x: 10, y: 20, width: 100, height: 40 },
        hittable: false,
      },
    ]);
  const changedSnapshot = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Next screen',
      rect: { x: 10, y: 20, width: 100, height: 40 },
      hittable: true,
    },
  ]);
  const device = createInteractionDevice(nonHittableSnapshot(), {
    captureSnapshot: async () => {
      captureCount += 1;
      return { snapshot: captureCount === 1 ? nonHittableSnapshot() : changedSnapshot };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    verify: true,
  });

  assert.equal(result.kind, 'selector');
  if (result.kind !== 'selector') return;
  assert.equal(result.targetHittable, false);
  assert.equal(result.evidence?.changedFromBefore, true);
  // The "may have had no visible effect" warning is contradicted by the
  // evidence sitting next to it — it must be dropped.
  assert.equal('hint' in result, false);
});

test('runtime press with settle drops the non-hittable hint when the diff proves a change', async () => {
  const nonHittableSnapshot = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Continue',
      rect: { x: 10, y: 20, width: 100, height: 40 },
      hittable: false,
    },
  ]);
  const changedSnapshot = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'StaticText',
      label: 'Welcome',
      rect: { x: 10, y: 20, width: 100, height: 40 },
      hittable: true,
    },
  ]);
  let captureCount = 0;
  const device = createInteractionDevice(nonHittableSnapshot, {
    captureSnapshot: async () => {
      captureCount += 1;
      return { snapshot: captureCount === 1 ? nonHittableSnapshot : changedSnapshot };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    settle: { quietMs: 25, timeoutMs: 2_000 },
  });

  assert.equal(result.kind, 'selector');
  if (result.kind !== 'selector') return;
  assert.equal(result.targetHittable, false);
  assert.deepEqual(result.settle?.diff?.summary, { additions: 1, removals: 1, unchanged: 0 });
  assert.equal('hint' in result, false);
});

test('runtime press keeps the non-hittable hint when evidence shows no change', async () => {
  const nonHittableSnapshot = makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: 'Continue',
      rect: { x: 10, y: 20, width: 100, height: 40 },
      hittable: false,
    },
  ]);
  const device = createInteractionDevice(nonHittableSnapshot, {
    tap: async () => ({ ok: true }),
  });

  const verified = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    verify: true,
  });
  assert.equal(verified.evidence?.changedFromBefore, false);
  assert.match(
    ('hint' in verified ? verified.hint : undefined) ?? '',
    /may have had no visible effect/,
  );

  const unverified = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
  });
  assert.match(
    ('hint' in unverified ? unverified.hint : undefined) ?? '',
    /may have had no visible effect/,
  );
});

test('runtime press without verify omits evidence entirely', async () => {
  const device = createInteractionDevice(selectorSnapshot(), {
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
  });

  assert.equal('evidence' in result, false);
});

test('runtime press with verify reports unchanged evidence when the post-action capture matches', async () => {
  const device = createInteractionDevice(selectorSnapshot(), {
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    verify: true,
  });

  assert.equal(result.kind, 'selector');
  assert.ok(result.evidence);
  assert.equal(result.evidence?.changedFromBefore, false);
  assert.equal(result.evidence?.nodeCount, 1);
  assert.equal(result.evidence?.interactiveNodeCount, 1);
  assert.equal(typeof result.evidence?.digest, 'string');
  assert.ok(result.evidence?.digest.startsWith('ax1:'));
});

test('runtime press with verify reports changedFromBefore true when the post-action capture differs', async () => {
  let captureCount = 0;
  const device = createInteractionDevice(selectorSnapshot(), {
    captureSnapshot: async () => {
      captureCount += 1;
      if (captureCount === 1) return { snapshot: selectorSnapshot() };
      return {
        snapshot: makeSnapshotState([
          {
            index: 0,
            depth: 0,
            type: 'Button',
            label: 'Continue',
            value: 'Continue',
            rect: { x: 10, y: 20, width: 100, height: 40 },
            hittable: true,
          },
          {
            index: 1,
            depth: 0,
            type: 'Text',
            label: 'Loading…',
            rect: { x: 10, y: 80, width: 100, height: 20 },
            hittable: true,
          },
        ]),
      };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    verify: true,
  });

  assert.equal(result.kind, 'selector');
  assert.ok(result.evidence);
  assert.equal(result.evidence?.changedFromBefore, true);
  assert.equal(result.evidence?.nodeCount, 2);
});

// #2438: iOS serves a web sign-in sheet (com.apple.SafariViewService) IN PLACE over a
// still-foreground app, so a capture of the sheet and a capture of the app describe DIFFERENT
// surfaces. `--verify` must not answer "did this change?" by comparing their node digests.
const WEB_SIGN_IN_SHEET_BUNDLE_ID = 'com.apple.SafariViewService';
const WEB_SIGN_IN_DISCLOSURE = iosSystemSurfaceDisclosure(WEB_SIGN_IN_SHEET_BUNDLE_ID);

function webSignInSheetSnapshot(labels: string[]): SnapshotState {
  return {
    ...makeSnapshotState(
      labels.map((label, index) => ({
        index,
        depth: 0,
        type: 'Button',
        label,
        rect: { x: 10, y: 20 + index * 50, width: 200, height: 40 },
        hittable: true,
      })),
    ),
    systemSurface: { bundleId: WEB_SIGN_IN_SHEET_BUNDLE_ID, kind: 'web-auth' },
  };
}

test('runtime press with verify discloses the surface change when a sign-in sheet replaces the app', async () => {
  let captureCount = 0;
  const device = createInteractionDevice(selectorSnapshot(), {
    captureSnapshot: async () => {
      captureCount += 1;
      // Capture 1 resolves the target against app content; capture 2 is the verify capture, taken
      // after the sheet was presented in place over that app.
      return {
        snapshot:
          captureCount === 1
            ? selectorSnapshot()
            : webSignInSheetSnapshot(['Sign in with Example', 'Cancel']),
      };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    verify: true,
  });

  assert.equal(result.kind, 'selector');
  assert.deepEqual(result.evidence?.surfaceChange, {
    from: 'app',
    to: WEB_SIGN_IN_SHEET_BUNDLE_ID,
    disclosure: WEB_SIGN_IN_DISCLOSURE,
  });
  // The transition is what changed, not a digest comparison between two different surfaces.
  assert.equal(result.evidence?.changedFromBefore, true);
});

test('runtime press with verify reports the sheet leaving even when the two digests coincide', async () => {
  const sheet: SnapshotState = {
    ...selectorSnapshot(),
    systemSurface: { bundleId: WEB_SIGN_IN_SHEET_BUNDLE_ID, kind: 'web-auth' },
  };
  const app = selectorSnapshot();
  // The premise this test exists for: the sheet tree and the app tree that replaces it digest
  // identically, so a digest comparison would report "nothing changed" across a whole-surface
  // replacement. The surfaces, not the digests, answer the question.
  assert.equal(summarizeAxEvidence(sheet.nodes).digest, summarizeAxEvidence(app.nodes).digest);
  let captureCount = 0;
  const device = createInteractionDevice(sheet, {
    captureSnapshot: async () => {
      captureCount += 1;
      return { snapshot: captureCount === 1 ? sheet : app };
    },
    tap: async () => ({ ok: true }),
  });

  const result = await device.interactions.press(selector('label=Continue'), {
    session: 'default',
    verify: true,
  });

  assert.equal(result.kind, 'selector');
  assert.equal(result.evidence?.surfaceChange?.from, WEB_SIGN_IN_SHEET_BUNDLE_ID);
  assert.equal(result.evidence?.surfaceChange?.to, 'app');
  assert.match(result.evidence?.surfaceChange?.disclosure ?? '', /sign-in sheet/);
  // The sheet is gone, so the standing "is presented over the app" sentence cannot be the one used.
  assert.notEqual(result.evidence?.surfaceChange?.disclosure, WEB_SIGN_IN_DISCLOSURE);
  assert.equal(result.evidence?.changedFromBefore, true);
});

test('runtime fill without verify omits evidence entirely', async () => {
  const device = createInteractionDevice(fillableSnapshot(), {
    fill: async () => ({ ok: true }),
  });

  const result = await device.interactions.fill(selector('label=Email'), 'hi', {
    session: 'default',
  });

  assert.equal('evidence' in result, false);
});

test('runtime fill with verify reports evidence and detects a changed post-action capture', async () => {
  let captureCount = 0;
  const device = createInteractionDevice(fillableSnapshot(), {
    captureSnapshot: async () => {
      captureCount += 1;
      if (captureCount === 1) return { snapshot: fillableSnapshot() };
      return {
        snapshot: makeSnapshotState([
          {
            index: 0,
            depth: 0,
            type: 'XCUIElementTypeTextField',
            label: 'Email',
            value: 'hi',
            rect: { x: 20, y: 10, width: 60, height: 40 },
            hittable: true,
          },
        ]),
      };
    },
    fill: async () => ({ ok: true }),
  });

  const result = await device.interactions.fill(selector('label=Email'), 'hi', {
    session: 'default',
    verify: true,
  });

  assert.equal(result.kind, 'selector');
  assert.ok(result.evidence);
  // Digest is over (type, label, identifier) only, so a value-only change does
  // not flip the digest — this is intentional (see snapshot-evidence.ts docs).
  assert.equal(result.evidence?.changedFromBefore, false);
  assert.equal(result.evidence?.nodeCount, 1);
});

test('runtime fill resolves refs and forwards delay to the backend primitive', async () => {
  const calls: Array<{
    point: Point;
    text: string;
    delayMs?: number;
  }> = [];
  const device = createInteractionDevice(fillableSnapshot(), {
    captureSnapshot: async () => {
      throw new Error('ref fill should use the stored session snapshot');
    },
    fill: async (_context, point, text, options) => {
      calls.push({
        point,
        text,
        delayMs: options?.delayMs,
      });
    },
  });

  const result = await device.interactions.fill(ref('@e1'), 'hello', {
    session: 'default',
    delayMs: 25,
  });

  assert.deepEqual(calls, [
    {
      point: { x: 50, y: 30 },
      text: 'hello',
      delayMs: 25,
    },
  ]);
  assert.equal(result.kind, 'ref');
  assert.deepEqual(result.target, { kind: 'ref', ref: '@e1' });
  assert.equal(result.text, 'hello');
  assert.equal(result.warning, undefined);
});

test('Vega fill skips a non-editable edit role and fills the editable alternative without warning', async () => {
  const edit = { type: 'edit', depth: 0, hittable: true };
  const snapshot = makeSnapshotState([
    { ...edit, index: 0, identifier: 'summary', rect: { x: 0, y: 0, width: 100, height: 40 } },
    {
      ...edit,
      index: 1,
      identifier: 'entry',
      editable: true,
      rect: { x: 0, y: 60, width: 100, height: 40 },
    },
  ]);
  const points: Point[] = [];
  const device = createInteractionDevice(snapshot, {
    platform: 'vega',
    fill: async (_context, point) => {
      points.push(point);
    },
  });

  const result = await device.interactions.fill(
    selector('id=summary editable=true || id=entry'),
    'hello',
    { session: 'default' },
  );

  assert.deepEqual(points, [{ x: 50, y: 80 }]);
  assert.equal(result.warning, undefined);
});

test('runtime fill warns when the resolved target is not a text input', async () => {
  const device = createInteractionDevice(selectorSnapshot(), {
    fill: async () => {},
  });

  const result = await device.interactions.fill(selector('label=Continue'), 'hello', {
    session: 'default',
  });

  assert.match(result.warning ?? '', /attempting fill anyway/);
});

test('coordinate tap with out-of-bounds point warns when session has viewport', async () => {
  const device = createInteractionDevice(
    makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Application',
        rect: { x: 0, y: 0, width: 400, height: 800 },
        hittable: true,
      },
    ]),
    {
      tap: async () => ({ ok: true }),
    },
  );

  const result = await device.interactions.click(
    { kind: 'point', x: 500, y: 500 },
    {
      session: 'default',
    },
  );

  assert.equal(result.kind, 'point');
  assert.equal(
    result.warning,
    'Coordinates (500, 500) are outside the last-known viewport (400x800). The tap will be forwarded anyway; take a fresh snapshot if the screen changed.',
  );
});

test('coordinate tap with in-bounds point has no warning', async () => {
  const device = createInteractionDevice(
    makeSnapshotState([
      {
        index: 0,
        depth: 0,
        type: 'Application',
        rect: { x: 0, y: 0, width: 400, height: 800 },
        hittable: true,
      },
    ]),
    {
      tap: async () => ({ ok: true }),
    },
  );

  const result = await device.interactions.click(
    { kind: 'point', x: 200, y: 400 },
    {
      session: 'default',
    },
  );

  assert.equal(result.kind, 'point');
  assert.equal('warning' in result, false);
});

test('coordinate tap with no session snapshot has no warning', async () => {
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      tap: async () => ({ ok: true }),
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
  });

  const result = await device.interactions.click(
    { kind: 'point', x: 500, y: 500 },
    {
      session: 'default',
    },
  );

  assert.equal(result.kind, 'point');
  assert.equal('warning' in result, false);
});

// --- multi-ref plan lowering (press @e1,@e2,...) ---

function pinPadSnapshot(): SnapshotState {
  return makeSnapshotState([
    {
      index: 0,
      depth: 0,
      type: 'Button',
      label: '1',
      value: '1',
      rect: { x: 10, y: 20, width: 60, height: 60 },
      hittable: true,
    },
    {
      index: 1,
      depth: 0,
      type: 'Button',
      label: '2',
      value: '2',
      rect: { x: 80, y: 20, width: 60, height: 60 },
      hittable: true,
    },
    {
      index: 2,
      depth: 0,
      type: 'Button',
      label: '3',
      value: '3',
      rect: { x: 150, y: 20, width: 60, height: 60 },
      hittable: true,
    },
  ]);
}

test('runtime press plan dispatches every member as an ordinary press and reports the summary', async () => {
  const taps: Array<{ point: Point; count?: number }> = [];
  const device = createInteractionDevice(pinPadSnapshot(), {
    tap: async (_context, point, options) => {
      taps.push({ point, count: options?.count });
      return { ok: true };
    },
  });

  const result = await device.interactions.press(ref('@e1'), {
    session: 'default',
    refs: ['e1', 'e2', 'e1'],
  });

  assert.equal(taps.length, 3);
  assert.deepEqual(result.sequence?.pressed, 3);
  assert.deepEqual(result.sequence?.refs, ['@e1', '@e2', '@e1']);
  // Each member dispatches its own resolved center: @e1 at (40, 50), @e2 at
  // (110, 50), and the repeated @e1 again at (40, 50) — asserted literally so
  // the test fails if any member resolves against a different member's point.
  assert.deepEqual(
    taps.map((tap) => tap.point),
    [
      { x: 40, y: 50 },
      { x: 110, y: 50 },
      { x: 40, y: 50 },
    ],
  );
  assert.deepEqual(result.sequence?.points, [
    { x: 40, y: 50 },
    { x: 110, y: 50 },
    { x: 40, y: 50 },
  ]);
});

test('runtime press plan sleeps intervalMs between keys and passes count to every member', async () => {
  const taps: string[] = [];
  const sleeps: number[] = [];
  const device = createInteractionDevice(pinPadSnapshot(), {
    tap: async () => {
      taps.push('tap');
      return { ok: true };
    },
    // The test clock observes every inter-key wait the plan asks for.
    clock: {
      now: () => 0,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    },
  });

  const result = await device.interactions.press(ref('@e1'), {
    session: 'default',
    refs: ['e1', 'e1'],
    intervalMs: 1,
    count: 2,
  });

  assert.equal(taps.length, 2);
  assert.deepEqual(sleeps, [1]);
  assert.deepEqual(result.sequence?.pressed, 2);
});

test('runtime press plan refuses a non-ref target', async () => {
  const device = createInteractionDevice(pinPadSnapshot(), {
    tap: async () => ({ ok: true }),
  });

  await assert.rejects(
    device.interactions.press({ kind: 'point', x: 1, y: 2 }, { refs: ['e1'] }),
    /multi-ref press plan requires ref targets/,
  );
});

test('runtime press plan names the refused key and the pending keys when a member fails', async () => {
  const taps: Point[] = [];
  const device = createInteractionDevice(pinPadSnapshot(), {
    tap: async (_context, point) => {
      taps.push(point);
      if (taps.length === 2) {
        throw new AppError('COMMAND_FAILED', 'the second key refused on the backend');
      }
      return { ok: true };
    },
  });

  await assert.rejects(
    device.interactions.press(ref('@e1'), { session: 'default', refs: ['e1', 'e2'] }),
    (error: AppError) => {
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.details?.refPlanKey, '@e2');
      assert.deepEqual(error.details?.refPlanPending, []);
      return true;
    },
  );
  assert.equal(taps.length, 2);
});

test('a selector capture failure before admission reports no dispatch and retains its reason', async () => {
  const device = createInteractionDevice(selectorSnapshot(), {
    captureSnapshot: async () => {
      throw new AppError('COMMAND_FAILED', 'capture refused', {
        reason: 'native_only_simulator_snapshot_refused',
      });
    },
    tap: async () => assert.fail('tap must not run'),
  });
  await assert.rejects(
    device.interactions.press(selector('label=Continue'), { session: 'default' }),
    {
      details: { reason: 'native_only_simulator_snapshot_refused', dispatched: 'no' },
    },
  );
});

test('a tap failure after admission is not reclassified as a safe retry', async () => {
  const error = new AppError('COMMAND_FAILED', 'missing receipt');
  const device = createInteractionDevice(selectorSnapshot(), {
    tap: async () => {
      throw error;
    },
  });
  await assert.rejects(
    device.interactions.press({ kind: 'point', x: 10, y: 15 }),
    (failure) => failure === error && error.details?.dispatched === undefined,
  );
});
