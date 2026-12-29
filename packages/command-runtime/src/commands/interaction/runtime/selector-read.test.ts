import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { AgentDeviceBackend, BackendSnapshotOptions } from '@agent-device/contracts/backend';
import { createLocalArtifactAdapter } from '@agent-device/host-kit/local-artifact-adapter';
import { createAgentDevice } from '../../../runtime.ts';
import { localCommandPolicy } from '@agent-device/contracts/command-policy';
import type { CommandSessionStore } from '@agent-device/contracts/runtime-contract';
import { selector } from './selector-read-utils.ts';
import { makeSnapshotState } from '@agent-device/selectors/snapshot-geometry-fixtures';
import {
  createFakeClock,
  createSelectorDevice,
  selectorReadSnapshot,
} from './__tests__/test-utils/index.ts';
import { AppError, readElementMatchCandidateRefs } from '@agent-device/kernel/errors';
import { STALE_REF_HINT } from '@agent-device/selectors';
import { createMemorySessionStore } from '../../../command-runtime/runtime-factory.ts';

test('runtime get reads text from a selector target', async () => {
  const snapshot = selectorReadSnapshot();
  const device = createSelectorDevice(snapshot, {
    readText: 'Backend expanded text',
  });

  const result = await device.selectors.get({
    session: 'default',
    property: 'text',
    target: { kind: 'selector', selector: 'label=Continue' },
  });

  assert.equal(result.kind, 'text');
  assert.deepEqual(result.target, { kind: 'selector', selector: 'label=Continue' });
  assert.equal(result.text, 'Backend expanded text');
  assert.equal(result.node.label, 'Continue');
  assert.deepEqual(result.selectorChain, [
    'role="button" label="Continue"',
    'label="Continue"',
    'value="Continue"',
  ]);
});

test('runtime get text and is text refuse a clipped node and accept the complete one', async () => {
  const complete = selectorReadSnapshot();
  const clipped = makeSnapshotState([{ ...complete.nodes[0]!, textClipped: true }]);
  const read = (snapshot: typeof complete) =>
    createSelectorDevice(snapshot).selectors.get({
      session: 'default',
      property: 'text',
      target: { kind: 'selector', selector: 'label=Continue' },
    });

  const assertText = (snapshot: typeof complete) =>
    createSelectorDevice(snapshot).selectors.is({
      session: 'default',
      predicate: 'text',
      selector: 'label=Continue',
      expectedText: 'Continue',
    });
  const isClipped = (error: unknown) =>
    error instanceof AppError && error.details?.reason === 'text_clipped';

  assert.equal((await read(complete)).kind, 'text');
  await assertText(complete);
  await assert.rejects(read(clipped), isClipped);
  await assert.rejects(assertText(clipped), isClipped);
});

test('runtime get selector target captures fresh snapshot without a stored session snapshot', async () => {
  const snapshot = selectorReadSnapshot();
  const sessions = createMemorySessionStore([{ name: 'default' }]);
  let captures = 0;
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: async () => {
        captures += 1;
        return { snapshot };
      },
      readText: async () => ({ text: 'Fresh text' }),
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
  });

  const result = await device.selectors.get({
    property: 'text',
    target: selector('label=Continue'),
    session: 'default',
  });

  assert.ok(result.kind === 'text');
  assert.equal(result.text, 'Fresh text');
  assert.equal(captures, 1);
  assert.equal((await sessions.get('default'))?.snapshot?.nodes[0]?.label, 'Continue');
});

test('runtime get returns attrs for a ref target without recapturing', async () => {
  const snapshot = selectorReadSnapshot();
  let captures = 0;
  const device = createSelectorDevice(snapshot, {
    captureSnapshot: () => {
      captures += 1;
      return { snapshot };
    },
  });

  const result = await device.selectors.get({
    session: 'default',
    property: 'attrs',
    target: { kind: 'ref', ref: '@e1' },
  });

  assert.equal(result.kind, 'attrs');
  assert.deepEqual(result.target, { kind: 'ref', ref: '@e1' });
  assert.equal(result.node.label, 'Continue');
  assert.equal(captures, 0);
});

test('runtime get on a ref the stored tree no longer lists refuses with ref_not_found', async () => {
  let captures = 0;
  const device = createSelectorDevice(selectorReadSnapshot(), {
    captureSnapshot: () => {
      captures += 1;
      return { snapshot: selectorReadSnapshot() };
    },
  });

  await assert.rejects(
    () =>
      device.selectors.get({
        session: 'default',
        property: 'attrs',
        target: { kind: 'ref', ref: '@e9' },
      }),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.deepEqual(error.details, { reason: 'ref_not_found', ref: 'e9', hint: STALE_REF_HINT });
      return true;
    },
  );
  assert.equal(captures, 0, 'a stale ref is refused on the stored tree, never re-captured');
});

test('runtime wait on a ref tells a node the tree lacks from one it lists without a label', async () => {
  const unlabeled = makeSnapshotState([
    { index: 0, depth: 0, type: 'Other', rect: { x: 0, y: 0, width: 100, height: 100 } },
  ]);
  const device = createSelectorDevice(unlabeled, {
    captureSnapshot: () => ({ snapshot: unlabeled }),
  });
  const refusal = async (ref: string): Promise<AppError> => {
    try {
      await device.selectors.wait({
        session: 'default',
        target: { kind: 'ref', ref, timeoutMs: 100 },
      });
    } catch (error) {
      assert.ok(error instanceof AppError);
      return error;
    }
    throw new Error(`wait ${ref} resolved`);
  };

  const missing = await refusal('@e9');
  assert.equal(missing.code, 'COMMAND_FAILED');
  assert.deepEqual(missing.details, { reason: 'ref_not_found', ref: 'e9', hint: STALE_REF_HINT });

  const ref = unlabeled.nodes[0]!.ref;
  const blank = await refusal(`@${ref}`);
  assert.equal(blank.code, 'COMMAND_FAILED');
  assert.deepEqual(blank.details, { reason: 'ref_unlabeled', ref });
});

test('runtime selectors pass runtime signal to backend snapshot capture', async () => {
  const snapshot = selectorReadSnapshot();
  const controller = new AbortController();
  let signal: AbortSignal | undefined;
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: async (context) => {
        signal = context.signal;
        return { snapshot };
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot }]),
    policy: localCommandPolicy(),
    signal: controller.signal,
  });

  const result = await device.selectors.get({
    property: 'attrs',
    target: selector('label=Continue'),
    session: 'default',
  });

  assert.equal(result.kind, 'attrs');
  assert.equal(signal, controller.signal);
});

test('runtime find get_text reads the matched node', async () => {
  const device = createSelectorDevice(selectorReadSnapshot(), {
    readText: 'Continue',
  });

  const result = await device.selectors.find({
    session: 'default',
    locator: 'text',
    query: 'Continue',
    action: 'get_text',
  });

  assert.equal(result.kind, 'text');
  assert.equal(result.ref, '@e1');
  assert.equal(result.text, 'Continue');
  assert.equal(result.node.label, 'Continue');
});

test('runtime find accepts selector expression queries', async () => {
  const device = createSelectorDevice(selectorReadSnapshot());

  const result = await device.selectors.find({
    session: 'default',
    query: 'label="Continue"',
    action: 'exists',
  });

  assert.deepEqual(result, { kind: 'found', found: true });
});

test('runtime web find text does not pass locator text as browser selector scope', async () => {
  const snapshot = selectorReadSnapshot();
  let captureOptions: BackendSnapshotOptions | undefined;
  const device = createAgentDevice({
    backend: {
      platform: 'web',
      captureSnapshot: async (_context, options) => {
        captureOptions = options;
        return { snapshot };
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot }]),
    policy: localCommandPolicy(),
  });

  const result = await device.selectors.find({
    session: 'default',
    locator: 'text',
    query: 'Continue',
    action: 'exists',
  });

  assert.deepEqual(result, { kind: 'found', found: true });
  assert.equal(captureOptions?.scope, undefined);
});

test('runtime find wait reports sparse snapshot verdicts on the selector-read route', async () => {
  const initialSnapshot = selectorReadSnapshot();
  const session = { name: 'default', snapshot: initialSnapshot };
  const sessions = {
    get: () => session,
    set: (record) => {
      session.snapshot = record.snapshot ?? session.snapshot;
    },
  } satisfies CommandSessionStore;
  const sparseSnapshot = makeSnapshotState(
    [
      {
        index: 0,
        type: 'Application',
      },
    ],
    {
      backend: 'xctest',
      snapshotQuality: {
        state: 'sparse',
        backend: 'private-ax',
        reason: 'sparse tree',
        reasonCode: 'sparse-tree',
      },
    },
  );
  const device = createAgentDevice({
    backend: {
      platform: 'ios',
      captureSnapshot: async () => ({
        snapshot: sparseSnapshot,
        quality: sparseSnapshot.snapshotQuality,
      }),
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
    clock: {
      now: () => 0,
      sleep: async () => {},
    },
  });

  await assert.rejects(
    () =>
      device.selectors.find({
        session: 'default',
        locator: 'text',
        query: 'Never appears',
        action: 'wait',
        timeoutMs: 100,
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'find could not read the current accessibility tree');
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'find_snapshot_unreadable');
      assert.equal(details?.verdictReason, 'sparse tree');
      assert.equal(details?.verdictReasonCode, 'sparse-tree');
      assert.match(String(details?.hint ?? ''), /snapshot quality verdict is sparse/);
      return true;
    },
  );
  assert.equal(session.snapshot, initialSnapshot);
});

test('runtime find wait skips hidden-content hint derivation on every poll (#1270)', async () => {
  // A `wait`'s presence check never consumes scroll hints, so every poll must ask the capture
  // layer to skip deriving them — otherwise a single pathological `dumpsys activity top` call
  // can eat the whole wait budget from inside this loop.
  const snapshot = selectorReadSnapshot();
  const captureOptionsCalls: Array<BackendSnapshotOptions | undefined> = [];
  let elapsed = 0;
  const device = createAgentDevice({
    backend: {
      platform: 'android',
      captureSnapshot: async (_context, options) => {
        captureOptionsCalls.push(options);
        return { snapshot };
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default', snapshot }]),
    policy: localCommandPolicy(),
    clock: {
      now: () => elapsed,
      sleep: async () => {
        elapsed += 300;
      },
    },
  });

  await assert.rejects(
    () =>
      device.selectors.find({
        session: 'default',
        locator: 'text',
        query: 'Never appears',
        action: 'wait',
        timeoutMs: 500,
      }),
    /find wait timed out/,
  );

  assert.equal(captureOptionsCalls.length >= 2, true);
  for (const options of captureOptionsCalls) {
    assert.equal(options?.includeHiddenContentHints, false);
  }
});

test('runtime find wait cancels and joins a capture that consumes its full deadline', async () => {
  const initial = selectorReadSnapshot();
  const sessions = createMemorySessionStore([{ name: 'default', snapshot: initial }]);
  let captureCount = 0;
  const device = createAgentDevice({
    backend: {
      platform: 'android',
      captureSnapshot: async (context) => {
        captureCount += 1;
        return await new Promise((resolve) => {
          context.signal?.addEventListener(
            'abort',
            () => {
              setTimeout(
                () =>
                  resolve({
                    snapshot: makeSnapshotState([
                      { index: 0, depth: 0, type: 'Other', label: 'Late screen' },
                    ]),
                  }),
                5,
              );
            },
            { once: true },
          );
        });
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
  });

  await assert.rejects(
    device.selectors.find({
      session: 'default',
      locator: 'text',
      query: 'Never appears',
      action: 'wait',
      timeoutMs: 20,
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'wait_capture_stalled');
      assert.equal(details?.captureStalled, true);
      return true;
    },
  );
  assert.equal(captureCount, 1);
  assert.deepEqual((await sessions.get('default'))?.snapshot, initial);
});

// ---------------------------------------------------------------------------
// Wait polls ride out captures that judged the screen unreadable (the
// mid-transition Android helper content verdicts) instead of aborting the
// wait — the live-validated destination-guard gap from #1349's PR review.
// (#1349's own in-loop landmark identity verification tests — the
// `target.recordedLandmark` cases — moved to `wait-selector.test.ts`, the
// 1:1 topology location for `wait-selector.ts`; #1478 P5 step 2 cell 7.)
// ---------------------------------------------------------------------------

function landmarkScreen(parentLabel: string) {
  return makeSnapshotState([
    { index: 0, depth: 0, type: 'Other', label: parentLabel },
    {
      index: 1,
      depth: 1,
      parentIndex: 0,
      type: 'StaticText',
      label: 'Screen X',
      rect: { x: 0, y: 0, width: 100, height: 20 },
    },
  ]);
}

function unreadableCaptureError() {
  return new AppError(
    'COMMAND_FAILED',
    'Android snapshot helper returned insufficient foreground app content',
    {
      androidSnapshotHelperFailureReason: 'content-poor-app-window',
      retriable: true,
    },
  );
}

function waitDeviceWithCaptures(captures: Array<() => ReturnType<typeof landmarkScreen>>) {
  let call = 0;
  return createAgentDevice({
    backend: {
      platform: 'android',
      captureSnapshot: async () => {
        const produce = captures[Math.min(call, captures.length - 1)]!;
        call += 1;
        return { snapshot: produce() };
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
    clock: createFakeClock(),
  });
}

test('runtime wait rides out an unreadable mid-transition capture and succeeds on the next poll', async () => {
  const device = waitDeviceWithCaptures([
    () => {
      throw unreadableCaptureError();
    },
    () => landmarkScreen('Detail Screen'),
  ]);

  const result = await device.selectors.wait({
    session: 'default',
    target: { kind: 'selector', selector: 'label="Screen X"', timeoutMs: 5000 },
  });

  assert.equal(result.kind, 'selector');
  if (result.kind !== 'selector') throw new Error('unreachable');
  assert.equal(result.waitedMs >= 300, true);
});

test('runtime wait rethrows the capture verdict when the screen never became readable', async () => {
  const device = waitDeviceWithCaptures([
    () => {
      throw unreadableCaptureError();
    },
  ]);

  await assert.rejects(
    device.selectors.wait({
      session: 'default',
      target: { kind: 'selector', selector: 'label="Screen X"', timeoutMs: 1000 },
    }),
    /insufficient foreground app content/,
  );
});

test('runtime wait classifies readable no-match polls as target absent', async () => {
  const empty = () => makeSnapshotState([{ index: 0, depth: 0, type: 'Other', label: 'Loading' }]);
  const device = waitDeviceWithCaptures([
    empty,
    () => {
      throw unreadableCaptureError();
    },
  ]);

  await assert.rejects(
    device.selectors.wait({
      session: 'default',
      target: { kind: 'selector', selector: 'label="Screen X"', timeoutMs: 1000 },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'wait timed out for selector: label="Screen X"');
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'wait_target_absent');
      assert.equal((details?.readableCaptures as number) > 0, true);
      return true;
    },
  );
});

test('runtime wait reports a stalled final capture after earlier unreadable verdicts', async () => {
  let captureCount = 0;
  const initial = makeSnapshotState([{ index: 0, depth: 0, type: 'Other', label: 'Initial' }]);
  const sessions = createMemorySessionStore([{ name: 'default', snapshot: initial }]);
  const device = createAgentDevice({
    backend: {
      platform: 'android',
      captureSnapshot: (context) => {
        captureCount += 1;
        if (captureCount === 1) throw unreadableCaptureError();
        return new Promise((resolve) => {
          context.signal?.addEventListener(
            'abort',
            () => {
              setTimeout(
                () =>
                  resolve({
                    snapshot: makeSnapshotState([
                      { index: 0, depth: 0, type: 'Other', label: 'Late capture' },
                    ]),
                  }),
                5,
              );
            },
            { once: true },
          );
        });
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
    clock: createFakeClock(),
  });

  await assert.rejects(
    device.selectors.wait({
      session: 'default',
      target: { kind: 'selector', selector: 'label="Screen X"', timeoutMs: 400 },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'wait timed out for selector: label="Screen X"');
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'wait_capture_stalled');
      assert.equal(details?.retriable, true);
      assert.equal(details?.readableCaptures, 0);
      assert.equal(typeof details?.waitedMs, 'number');
      return true;
    },
  );
  assert.deepEqual((await sessions.get('default'))?.snapshot, initial);
});

test('runtime wait does not call a deadline-truncated poll stalled after a readable capture', async () => {
  let captureCount = 0;
  const loading = makeSnapshotState([{ index: 0, depth: 0, type: 'Other', label: 'Loading' }]);
  const sessions = createMemorySessionStore([{ name: 'default' }]);
  const device = createAgentDevice({
    backend: {
      platform: 'android',
      captureSnapshot: async (context) => {
        captureCount += 1;
        if (captureCount === 1) return { snapshot: loading };
        return await new Promise((resolve) => {
          context.signal?.addEventListener(
            'abort',
            () => {
              setTimeout(() => resolve({ snapshot: loading }), 5);
            },
            { once: true },
          );
        });
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions,
    policy: localCommandPolicy(),
    clock: createFakeClock(),
  });

  await assert.rejects(
    device.selectors.wait({
      session: 'default',
      target: { kind: 'selector', selector: 'label="Screen X"', timeoutMs: 400 },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'wait timed out for selector: label="Screen X"');
      const details = (error as { details?: Record<string, unknown> }).details;
      assert.equal(details?.reason, 'wait_deadline_exceeded');
      assert.equal(details?.captureTruncated, true);
      assert.equal(details?.captureStalled, undefined);
      return true;
    },
  );
  assert.equal(captureCount, 2);
  assert.deepEqual((await sessions.get('default'))?.snapshot, loading);
});

function failingWaitDevice(produceError: () => Error): {
  device: ReturnType<typeof createAgentDevice>;
  attempts: () => number;
} {
  let attempts = 0;
  const device = createAgentDevice({
    backend: {
      platform: 'android',
      captureSnapshot: async () => {
        attempts += 1;
        throw produceError();
      },
    } satisfies AgentDeviceBackend,
    artifacts: createLocalArtifactAdapter({ cwd: process.cwd() }),
    sessions: createMemorySessionStore([{ name: 'default' }]),
    policy: localCommandPolicy(),
    clock: createFakeClock(),
  });
  return { device, attempts: () => attempts };
}

test('runtime wait still fails immediately on a non-content capture failure', async () => {
  const { device, attempts } = failingWaitDevice(
    () => new AppError('COMMAND_FAILED', 'adb device offline'),
  );

  await assert.rejects(
    device.selectors.wait({
      session: 'default',
      target: { kind: 'selector', selector: 'label="Screen X"', timeoutMs: 5000 },
    }),
    /adb device offline/,
  );
  // Fail-FAST, not fail-at-deadline: a single capture attempt, no polling.
  assert.equal(attempts(), 1);
});

test('runtime wait fails immediately on a helper MECHANISM failure even though it carries androidSnapshotHelperFailureReason', async () => {
  // The realistic wrapper shape: androidSnapshotHelperCaptureError /
  // androidSnapshotHelperUnavailableError stamp the SAME details key as the
  // content verdicts, but with free-form mechanism reasons. Those must not be
  // polled until the wait deadline — the broad any-string classifier would
  // ride this to the deadline and rethrow the same error, so the attempt
  // count (not the eventual message) is what makes this regression bite.
  const { device, attempts } = failingWaitDevice(
    () =>
      new AppError(
        'COMMAND_FAILED',
        'Android snapshot helper failed: instrumentation run timed out after 120000ms',
        {
          androidSnapshotHelperFailureReason: 'instrumentation run timed out after 120000ms',
          hint: 'The device may be busy; retry once it settles.',
        },
      ),
  );

  await assert.rejects(
    device.selectors.wait({
      session: 'default',
      target: { kind: 'selector', selector: 'label="Screen X"', timeoutMs: 5000 },
    }),
    /instrumentation run timed out/,
  );
  assert.equal(attempts(), 1);
});

const APPLICATION = {
  index: 0,
  type: 'Application',
  rect: { x: 0, y: 0, width: 800, height: 1200 },
};

const followButton = (index: number, x: number) => ({
  index,
  parentIndex: 0,
  type: 'Button',
  label: 'Follow',
  hittable: true,
  rect: { x, y: 100, width: 80, height: 40 },
});

// #1625 decision 1: `find <q> list` is the read-only inspection surface the ambiguity recovery
// hint points at. The test device's backend has no touch member, so a list that acted would throw.
test('runtime find list returns every matching node with its ref', async () => {
  const device = createSelectorDevice(
    makeSnapshotState([APPLICATION, followButton(1, 0), followButton(2, 90), followButton(3, 180)]),
  );

  const listed = await device.selectors.find({
    session: 'default',
    locator: 'text',
    query: 'Follow',
    action: 'list',
  });

  assert.equal(listed.kind, 'list');
  assert.deepEqual(
    listed.matches.map((entry) => entry.ref),
    ['@e2', '@e3', '@e4'],
  );
});

test('runtime find list on a unique match still lists instead of acting', async () => {
  const device = createSelectorDevice(
    makeSnapshotState([
      APPLICATION,
      {
        index: 1,
        parentIndex: 0,
        type: 'Cell',
        label: 'Dictionary',
        hittable: true,
        rect: { x: 0, y: 100, width: 800, height: 44 },
      },
    ]),
  );

  const listed = await device.selectors.find({
    session: 'default',
    query: 'Dictionary',
    action: 'list',
  });

  assert.equal(listed.kind, 'list');
  assert.deepEqual(
    listed.matches.map((entry) => entry.ref),
    ['@e2'],
  );
});

// #4685: a text-locator value read sees every match (its capture is not scoped to the first one),
// so `get text` cannot silently read one of several rows with different texts.
test('runtime find get text refuses several text matches unless --first or --last picks one', async () => {
  const device = createSelectorDevice(
    makeSnapshotState([
      APPLICATION,
      ...['Follow Ann', 'Follow Ben', 'Follow Cat'].map((label, row) => ({
        ...followButton(row + 1, row * 90),
        label,
      })),
    ]),
  );

  const error = await device.selectors
    .find({ session: 'default', locator: 'text', query: 'Follow', action: 'get_text' })
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(error instanceof AppError);
  assert.equal(error.code, 'AMBIGUOUS_MATCH');
  assert.deepEqual(readElementMatchCandidateRefs(error.details), ['e2', 'e3', 'e4']);

  const last = await device.selectors.find({
    session: 'default',
    locator: 'text',
    query: 'Follow',
    action: 'get_text',
    findLast: true,
  });
  assert.equal(last.kind === 'text' ? last.ref : undefined, '@e4');
});

// #4685 review: a value read counts the candidate set mutating find binds (`findOneNodeCandidates`),
// so a read and a click on the same query never bind different nodes.
test('runtime find get text never counts the application root that click excludes', async () => {
  const device = createSelectorDevice(
    makeSnapshotState([
      { ...APPLICATION, label: 'Settings' },
      {
        index: 1,
        parentIndex: 0,
        type: 'Button',
        label: 'Settings',
        hittable: true,
        rect: { x: 0, y: 100, width: 80, height: 40 },
      },
    ]),
  );

  const read = await device.selectors.find({
    session: 'default',
    locator: 'label',
    query: 'Settings',
    action: 'get_text',
  });
  assert.equal(read.kind === 'text' ? read.ref : undefined, '@e2');
});

test('runtime find get text binds the onscreen match over an offscreen duplicate', async () => {
  const device = createSelectorDevice(
    makeSnapshotState([
      APPLICATION,
      followButton(1, 0),
      { ...followButton(2, 0), rect: { x: 0, y: 2400, width: 80, height: 40 } },
    ]),
  );

  const read = await device.selectors.find({
    session: 'default',
    locator: 'text',
    query: 'Follow',
    action: 'get_text',
  });
  assert.equal(read.kind === 'text' ? read.ref : undefined, '@e2');

  // The offscreen twin is not a candidate, so --last cannot reach it by document order.
  const last = await device.selectors.find({
    session: 'default',
    locator: 'text',
    query: 'Follow',
    action: 'get_text',
    findLast: true,
  });
  assert.equal(last.kind === 'text' ? last.ref : undefined, '@e2');
});

// #4699 review: on a producer that issues its own refs (web, agent-browser), a static text line it
// left unaddressed has no ref and no rect. A value read only reports text, so it must still find
// that node, as `find list`, `wait text` and `snapshot` do.
test('runtime find get text reads a ref-less, rectless text node', async () => {
  const [root, total] = makeSnapshotState([
    APPLICATION,
    { index: 1, parentIndex: 0, type: 'StaticText', label: 'Order total $42.00' },
  ]).nodes;
  const { ref: _unissued, ...refless } = total!;
  assert.equal(refless.rect, undefined);
  const device = createSelectorDevice({ nodes: [root!, refless], createdAt: Date.now() });

  const read = await device.selectors.find({
    session: 'default',
    locator: 'text',
    query: 'Order total',
    action: 'get_text',
  });
  assert.equal(read.kind, 'text');
  assert.equal(read.kind === 'text' ? read.text : undefined, 'Order total $42.00');
});
