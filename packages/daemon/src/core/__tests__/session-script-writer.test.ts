import type { SessionAction } from '@agent-device/contracts/session';
import { test, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { HEAL_COMPLETE_SENTINEL, SessionScriptWriter } from '../session-script-writer.ts';
import { isInteractiveObservation, recordActionEntry } from '../session-action-recorder.ts';
import {
  makeAuthoringSession,
  makeRepairArmedSession,
  makeRepairCompleteSession,
  repairPublication,
  authoringPublication,
} from '../../__tests__/support/session-factories.ts';
import { markRepairTransactionComplete } from '../session-replay-transaction.ts';
import { NO_SCRIPT_PUBLICATION, scriptTargetPath } from '../session-script-publication-state.ts';
import { parseReplayScriptDetailed, resolveReplayAction } from '@agent-device/ad-script';
import { createLiveTestHostEnvironment, mkdtempForTestSync } from '@agent-device/test-kit';
import { failScriptStagingWrite } from '../../__tests__/support/script-staging-failure.ts';

const hostCwd = createLiveTestHostEnvironment().cwd;

function action(overrides: Partial<SessionAction> = {}): SessionAction {
  return { ts: Date.now(), command: 'click', positionals: [], flags: {}, ...overrides };
}

function writeAndParse(
  writer: SessionScriptWriter,
  session: Parameters<SessionScriptWriter['write']>[0],
) {
  const result = writer.write(session);
  if (!result.written) throw new Error('expected the script to be written');
  const script = fs.readFileSync(result.path, 'utf8');
  return { script, parsed: parseReplayScriptDetailed(script) };
}

// --- ADR 0012 decision 6, R6: the healed script is sliced from the boundary watermark ---

test('write() slices session.actions from saveScriptBoundary onward, excluding pre-watermark actions', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-boundary-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  // Fix 2: a repair-armed write only publishes once explicitly finalized
  // (`close --save-script`) — COMPLETE here to isolate THIS test's own concern
  // (boundary slicing), covered separately below.
  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { boundary: 2 }),
    actions: [
      action({ command: 'open', positionals: ['Demo'] }),
      action({ command: 'click', positionals: ['label="Old"'] }),
      action({ command: 'click', positionals: ['label="Kept 1"'] }),
      action({ command: 'click', positionals: ['label="Kept 2"'] }),
    ],
  });

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions.map((a) => a.command)).toEqual(['click', 'click']);
  expect(parsed.actions.map((a) => a.positionals[0])).toEqual(['label="Kept 1"', 'label="Kept 2"']);
});

test('write() with no boundary set (ordinary open/close --save-script) serializes the full history, unchanged', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-no-boundary-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeAuthoringSession('default', {
    actions: [
      action({ command: 'open', positionals: ['Demo'] }),
      action({ command: 'click', positionals: ['label="Save"'] }),
    ],
  });

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions.map((a) => a.command)).toEqual(['open', 'click']);
  expect(parsed.actions[0]?.positionals).toEqual(['Demo']);
  expect(parsed.actions[1]?.positionals).toEqual(['label="Save"']);
});

test('write() round-trips wait absent positionals without adding an annotation', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-wait-absent-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeAuthoringSession('default', {
    actions: [action({ command: 'wait', positionals: ['absent', 'label="Removed"', '2500'] })],
  });

  const { script, parsed } = writeAndParse(writer, session);
  expect(script).not.toContain('target-v1');
  expect(parsed.actions[0]?.positionals).toEqual(['absent', 'label="Removed"', '2500']);
});

test('write() escapes recorded literal ${...} text and keeps only recorder-inserted placeholders live', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-literal-interpolation-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeAuthoringSession('default');
  const targetEvidence = {
    role: 'button',
    label: 'Pay ${amount}',
    sibling: 0,
    viewportOrder: 0,
    ancestry: [{ role: 'form', label: 'Checkout ${step}' }],
    verification: 'verified' as const,
  };
  const entries = [
    { command: 'type', positionals: ['cost ${amount} \\${raw}'], flags: {} },
    {
      command: 'fill',
      positionals: ['label="Password"', 'hunter2'],
      flags: { recordAs: 'PASSWORD' },
    },
    { command: 'scroll', positionals: ['down'], flags: { until: 'label="${name}"' } },
    // Literal placeholder-shaped text stays literal, even with a matching --record-as name.
    { command: 'type', positionals: ['${PASSWORD}'], flags: {} },
    { command: 'fill', positionals: ['label="Other"', '${PASSWORD}'], flags: {} },
    // Session echo protection (ADR 0017) inserts live placeholders for later echoes of the secret.
    {
      command: 'fill',
      positionals: ['@e2', 'hunter2'],
      flags: {},
      result: { text: 'hunter2', selectorChain: ['label="Confirm"'] },
    },
    { command: 'click', positionals: ['@e3'], flags: {}, result: { refLabel: 'Hi hunter2' } },
    // Ref labels and annotations are matched literally and never interpolated.
    { command: 'click', positionals: ['@e4'], flags: {}, result: { refLabel: 'Pay ${amount}' } },
    { command: 'click', positionals: ['label="Pay ${amount}"'], flags: {}, targetEvidence },
  ];
  for (const entry of entries) recordActionEntry(session, { result: {}, ...entry }, hostCwd);

  const { script, parsed } = writeAndParse(writer, session);
  expect(script).not.toContain('hunter2');
  const scope = { values: { PASSWORD: 'secret', amount: 'WRONG', name: 'WRONG', step: 'WRONG' } };
  const resolved = parsed.actions.map((entry, index) =>
    resolveReplayAction(entry, scope, { file: 'test.ad', line: index + 2 }),
  );
  expect(resolved[0]?.positionals).toEqual(['cost ${amount} \\${raw}']);
  expect(resolved[1]?.positionals).toEqual(['label="Password"', 'secret']);
  expect(resolved[2]?.flags.until).toBe('label="${name}"');
  expect(resolved[3]?.positionals).toEqual(['${PASSWORD}']);
  expect(resolved[4]?.positionals).toEqual(['label="Other"', '${PASSWORD}']);
  expect(resolved[5]?.positionals).toEqual(['label="Confirm"', 'secret']);
  expect(resolved[6]?.flags.snapshotScope).toBe('Hi secret');
  expect(resolved[8]?.flags.snapshotScope).toBe('Pay ${amount}');
  expect(resolved[9]?.result?.refLabel).toBe('Pay ${amount}');
  expect(resolved[10]?.positionals).toEqual(['label="Pay ${amount}"']);
  expect(resolved[10]?.targetEvidence).toEqual(targetEvidence);
});

// #3197: the recording half of `scroll --until`. A recorded hunt for an
// off-screen element has to replay as the same hunt, so the flag must survive the
// recorder's declared-key filter AND the writer's line, then parse back as a flag.
test('write() carries a recorded scroll --until through to the script and back', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-scroll-until-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeAuthoringSession('default');
  recordActionEntry(
    session,
    {
      command: 'scroll',
      positionals: ['down'],
      flags: { until: 'label="Sign in"', settle: true },
      result: { direction: 'down' },
    },
    hostCwd,
  );

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions[0]?.command).toBe('scroll');
  expect(parsed.actions[0]?.positionals).toEqual(['down']);
  expect(parsed.actions[0]?.flags.until).toBe('label="Sign in"');
  // `--settle` is a per-request observation, not part of the step.
  expect(parsed.actions[0]?.flags.settle).toBeUndefined();
});

test('write() carries a recorded wait --raw through to the script and back', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-wait-raw-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeAuthoringSession('default');
  recordActionEntry(
    session,
    {
      command: 'wait',
      positionals: ['label="Sign in"', '2000'],
      flags: { snapshotRaw: true },
      result: {},
    },
    hostCwd,
  );

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions[0]?.positionals).toEqual(['label="Sign in"', '2000']);
  expect(parsed.actions[0]?.flags.snapshotRaw).toBe(true);
});

test.each(['authored', 'explicit-record'] as const)(
  'healed output preserves a snapshot with %s publication intent',
  (intent) => {
    const root = mkdtempForTestSync('agent-device-script-writer-retained-snapshot-');
    const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
    const session = makeRepairCompleteSession('default');
    const req = {
      token: 't',
      session: 'default',
      command: 'snapshot',
      positionals: [],
      flags:
        intent === 'explicit-record'
          ? {
              record: true,
              snapshotInteractiveOnly: true,
            }
          : { snapshotInteractiveOnly: true },
      ...(intent === 'authored' ? { internal: { replayPlanStep: true } } : {}),
    };
    recordActionEntry(
      session,
      {
        command: req.command,
        positionals: req.positionals,
        flags: req.flags,
        interactiveObservation: isInteractiveObservation(req),
      },
      hostCwd,
    );
    const { parsed } = writeAndParse(writer, session);
    expect(parsed.actions.map((entry) => entry.command)).toEqual(['snapshot']);
    expect(parsed.actions[0]?.flags.snapshotInteractiveOnly).toBe(true);
  },
);

test('a boundary-sliced script still strips diagnostic snapshot actions', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-snapshot-strip-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { boundary: 1 }),
    actions: [
      action({ command: 'open', positionals: ['Demo'] }),
      action({ command: 'snapshot', positionals: [] }),
      action({ command: 'snapshot', positionals: [], flags: { record: true } }),
      action({ command: 'click', positionals: ['label="Save"'] }),
    ],
  });

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions.map((a) => a.command)).toEqual(['click']);
});

// --- ADR 0012 decision 6, R4: a REPAIR-ARMED session's writer fails loudly
// on a bare `@ref` rather than emitting it. R4 scopes this to a session that
// went through `replay --save-script` arming (`saveScriptBoundary` set) — an
// ordinary `open`/`close --save-script` recording keeps its existing
// best-effort refLabel/scoped-snapshot fallback unchanged (see the "ordinary
// recording" test below).

test('a recorded ref that resolved to a selectorChain writes a clean selector line, never the bare ref', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-resolved-ref-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeRepairCompleteSession('default', {
    actions: [
      action({
        command: 'press',
        positionals: ['@e7'],
        result: { selectorChain: ['id="save-v2"'] },
      }),
    ],
  });

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions).toHaveLength(1);
  expect(parsed.actions[0]?.command).toBe('press');
  expect(parsed.actions[0]?.positionals).toEqual(['id="save-v2"']);
});

test('a recorded ref that never resolved to a selectorChain throws instead of emitting a bare @ref', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-bare-ref-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeRepairCompleteSession('default', {
    actions: [action({ command: 'press', positionals: ['@e7'] })],
  });

  const scriptPath = path.join(root, 'sessions', 'default', 'expected-not-written.ad');
  // BLOCKER 2: a repair commit failure is SURFACED via the result (never
  // swallowed into a bare `{written:false}`), not thrown — so close/teardown
  // can report it and keep the session for retry.
  const result = writer.write(session);
  expect(result.written).toBe(false);
  expect(result.written === false && result.error?.message).toMatch(/never resolved to a selector/);
  expect(fs.existsSync(scriptPath)).toBe(false);
  expect(fs.existsSync(path.join(root, 'sessions'))).toBe(false);
});

test('a recorded drag or pinch refuses a ref target that never resolved to a selector', () => {
  for (const [positionals, message] of [
    [['drag', '@e2', 'id="drop-target"'], /recorded drag endpoint.*never resolved to a selector/],
    [['drag', 'id="drag-source"', '@e3'], /recorded drag endpoint.*never resolved to a selector/],
    [['pinch', '2', '@e7'], /"gesture pinch 2 @e7".*never resolved to a selector/],
  ] as const) {
    const root = mkdtempForTestSync('agent-device-script-writer-gesture-ref-');
    const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
    const session = makeRepairCompleteSession('default', {
      actions: [action({ command: 'gesture', positionals: [...positionals] })],
    });

    const result = writer.write(session);
    expect(result.written).toBe(false);
    expect(result.written === false && result.error?.message).toMatch(message);
  }
});

test('a recorded drag writes and parses one targets-v1 annotation for both endpoints', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-drag-evidence-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const evidence = {
    role: 'view',
    ancestry: [],
    sibling: 0,
    viewportOrder: 0,
    verification: 'verified' as const,
  };
  const session = makeRepairCompleteSession('default', {
    actions: [
      action({
        command: 'gesture',
        positionals: ['drag', 'id="source"', 'id="destination"', '800', '500', '0'],
        flags: { settle: true, settleQuietMs: 25, timeoutMs: 2_000 },
        targetEvidences: {
          source: { ...evidence, id: 'source' },
          destination: { ...evidence, id: 'destination' },
        },
      }),
    ],
  });

  const { script, parsed } = writeAndParse(writer, session);
  expect(script.match(/agent-device:targets-v1/g)).toHaveLength(1);
  expect(parsed.actions[0]?.flags).toEqual({});
  expect(parsed.actions[0]?.targetEvidences).toEqual({
    source: { ...evidence, id: 'source' },
    destination: { ...evidence, id: 'destination' },
  });
});

test('a resolved fill that cleared the field writes a selector line with an empty text argument', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-clear-fill-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeRepairCompleteSession('default', {
    actions: [
      action({
        command: 'fill',
        positionals: ['@e3', ''],
        result: { selectorChain: ['id="email"'], text: '' },
      }),
    ],
  });

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions.map((a) => [a.command, a.positionals])).toEqual([
    ['fill', ['id="email"', '']],
  ]);
});

test('a bare-@ref fill action also fails loud, not just click-like commands', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-bare-ref-fill-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeRepairCompleteSession('default', {
    actions: [action({ command: 'fill', positionals: ['@e9', 'hello'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(false);
  expect(result.written === false && result.error?.message).toMatch(/never resolved to a selector/);
});

test('a bare @ref later in the same session (after a resolved earlier action) still fails loud, writing nothing', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-partial-write-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeRepairCompleteSession('default', {
    actions: [
      action({ command: 'open', positionals: ['Demo'] }),
      action({
        command: 'click',
        positionals: ['@e3'],
        result: { selectorChain: ['id="save"'] },
      }),
      action({ command: 'click', positionals: ['@e9'] }),
    ],
  });

  const result = writer.write(session);
  expect(result.written).toBe(false);
  expect(result.written === false && result.error?.message).toMatch(/never resolved to a selector/);
  expect(fs.existsSync(path.join(root, 'sessions'))).toBe(false);
});

test('an ordinary (non-repair-armed) recording keeps the existing bare-ref fallback, never throws', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-ordinary-bare-ref-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  // Ordinary recording (no repair boundary): this session was armed by plain
  // `open`/`close --save-script`, never by `replay --save-script` — R4 does
  // not apply.
  const session = makeAuthoringSession('default', {
    actions: [action({ command: 'click', positionals: ['@e12'], result: { refLabel: 'Save' } })],
  });

  const { parsed } = writeAndParse(writer, session);
  // The existing scoped-snapshot + bare-ref + trailing-label fallback still
  // applies unchanged: a scoped snapshot precedes the bare ref.
  expect(parsed.actions.map((a) => a.command)).toEqual(['snapshot', 'click']);
  expect(parsed.actions[1]?.positionals[0]).toBe('@e12');
});

// --- ADR 0012 decision 6 (P2): the default `.healed.ad` sibling is never
// silently clobbered — a human must review each healed diff before promoting.
// The publish primitive refuses ANY pre-existing target, complete or
// partial, uniformly (no lock, no lease, no overwrite). ---

// (a) publishing to an ABSENT target succeeds.
test('write() publishes cleanly when the target does not exist yet', () => {
  const root = fs.realpathSync(mkdtempForTestSync('agent-device-script-writer-absent-'));
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const healedPath = path.join(root, 'flows', 'login.healed.ad');

  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: healedPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(true);
  expect(result.written && result.path).toBe(healedPath);
  const script = fs.readFileSync(healedPath, 'utf8');
  expect(script).toContain(HEAL_COMPLETE_SENTINEL);
  const parsed = parseReplayScriptDetailed(script);
  expect(parsed.actions.map((a) => a.positionals[0])).toEqual(['id="new"']);
});

// (b) publishing when a COMPLETE sentinel-marked artifact exists is REFUSED,
// bytes unchanged.
test('write() refuses to clobber an existing COMPLETE DEFAULT .healed.ad', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-clobber-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const healedPath = path.join(root, 'flows', 'login.healed.ad');
  fs.mkdirSync(path.dirname(healedPath), { recursive: true });
  // A prior, unreviewed, COMPLETE healed script already sits at the default
  // sibling path — the publish primitive refuses ANY pre-existing target, so
  // this is refused regardless of the sentinel.
  fs.writeFileSync(
    healedPath,
    `context platform=ios device="x"\nclick id="old"\n${HEAL_COMPLETE_SENTINEL}\n`,
  );
  const before = fs.readFileSync(healedPath, 'utf8');

  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: healedPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  // BLOCKER 2c: a no-clobber refusal is surfaced via the result's error (a
  // distinct "already exists" message), not thrown; the prior complete diff is
  // untouched.
  const result = writer.write(session);
  expect(result.written).toBe(false);
  expect(result.written === false && result.error?.message).toMatch(/already exists/);
  expect(fs.readFileSync(healedPath, 'utf8')).toBe(before);
});

test('write() now refuses to clobber a stale PARTIAL (non-sentinel) .healed.ad at the default path too (behavior change: no more auto-overwrite)', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-clobber-partial-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const healedPath = path.join(root, 'flows', 'login.healed.ad');
  fs.mkdirSync(path.dirname(healedPath), { recursive: true });
  // A partial left over from a diverged-and-abandoned repair (pre-Fix-2 bug,
  // or any other incomplete write) — no completeness sentinel. The lock/lease
  // machinery used to distinguish this from a COMPLETE artifact and silently
  // overwrite it; the simplified publish primitive refuses ANY pre-existing
  // target uniformly, complete or partial alike.
  fs.writeFileSync(healedPath, 'context platform=ios device="x"\nclick id="stale-partial"\n');
  const before = fs.readFileSync(healedPath, 'utf8');

  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: healedPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(false);
  expect(result.written === false && result.error?.message).toMatch(/already exists/);
  expect(fs.readFileSync(healedPath, 'utf8')).toBe(before);
});

// --- #1258: `--force`/`--overwrite` opts into replacing an existing target
// atomically instead of refusing. ---

test('write(session, { force: true }) overwrites an existing COMPLETE target atomically', () => {
  const root = fs.realpathSync(mkdtempForTestSync('agent-device-script-writer-force-'));
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const healedPath = path.join(root, 'flows', 'login.healed.ad');
  fs.mkdirSync(path.dirname(healedPath), { recursive: true });
  fs.writeFileSync(
    healedPath,
    `context platform=ios device="x"\nclick id="old"\n${HEAL_COMPLETE_SENTINEL}\n`,
  );

  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: healedPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  const result = writer.write(session, { force: true });
  expect(result.written).toBe(true);
  expect(result.written && result.path).toBe(healedPath);
  const parsed = parseReplayScriptDetailed(fs.readFileSync(healedPath, 'utf8'));
  expect(parsed.actions.map((a) => a.positionals[0])).toEqual(['id="new"']);
  // The overwrite is atomic (rename-replace): only the published target
  // remains in the directory, no stray temp file left behind.
  expect(fs.readdirSync(path.dirname(healedPath))).toEqual([path.basename(healedPath)]);
});

test('write(session, { force: true }) overwrites an existing target for ORDINARY (non-repair) recording too', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-force-ordinary-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'existing.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'context platform=ios device="x"\nclick id="old"\n');

  // Ordinary open/close --save-script recording, not a repair.
  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('armed', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  const result = writer.write(session, { force: true });
  expect(result.written).toBe(true);
  const parsed = parseReplayScriptDetailed(fs.readFileSync(outPath, 'utf8'));
  expect(parsed.actions.map((a) => a.positionals[0])).toEqual(['id="new"']);
});

test('write(session) without { force: true } still refuses, even when a prior write in the same test used force', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-force-default-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'existing.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'context platform=ios device="x"\nclick id="old"\n');
  const before = fs.readFileSync(outPath, 'utf8');

  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('armed', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  // Default (no options / force omitted): refuse-on-exist, unchanged.
  expect(writer.write(session)).toMatchObject({
    written: false,
    error: { details: { reason: 'script_target_exists' } },
  });
  expect(fs.readFileSync(outPath, 'utf8')).toBe(before);
});

// The lock/lease machinery previously here (acquireLease/releaseLease/
// stealExpiredLease/the three-writer interleaving) is gone: the publish
// primitive is now a single exclusive `linkSync`, which already decides a
// concurrent race correctly without any lock — first writer wins, the loser
// sees `EEXIST` and is refused.
test('two writers racing on the SAME ABSENT target: exactly one linkSync wins, the other is refused (no lock involved)', () => {
  // Realpath'ed because the publish creates the entry in the directory the ancestry walk ANSWERED, and on
  // macOS `mkdtemp` spells the scratch root through the `/var` alias: this spy compares the entry's path
  // with the one it expects to see.
  const root = fs.realpathSync(mkdtempForTestSync('agent-device-script-writer-race-'));
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const healedPath = path.join(root, 'flows', 'login.healed.ad');
  fs.mkdirSync(path.dirname(healedPath), { recursive: true });

  const sessionA = makeRepairCompleteSession('writer-a', {
    scriptPublication: repairPublication('complete', { path: healedPath }),
    actions: [action({ command: 'click', positionals: ['id="from-a"'] })],
  });
  const sessionB = makeRepairCompleteSession('writer-b', {
    scriptPublication: repairPublication('complete', { path: healedPath }),
    actions: [action({ command: 'click', positionals: ['id="from-b"'] })],
  });

  // Force a genuine interleaving deterministically: just before writer A's
  // own final `linkSync` into `healedPath` runs, drive writer B's ENTIRE
  // publish to completion first — both writers started against the same
  // absent target, but B's own `linkSync` gets there first.
  const realLinkSync = fs.linkSync;
  let triggeredCompetingWriter = false;
  let resultB: ReturnType<SessionScriptWriter['write']> | undefined;
  const linkSpy = vi
    .spyOn(fs, 'linkSync')
    .mockImplementation((existingPath: fs.PathLike, newPath: fs.PathLike) => {
      if (!triggeredCompetingWriter && newPath === healedPath) {
        triggeredCompetingWriter = true;
        resultB = writer.write(sessionB);
      }
      return realLinkSync(existingPath, newPath);
    });

  const resultA = writer.write(sessionA);
  linkSpy.mockRestore();

  expect(resultB).toBeDefined();
  // Exactly one writer wins (its own linkSync creates the file), the other's
  // subsequent linkSync sees EEXIST and is cleanly refused — never both
  // silently succeeding, never a torn/mixed file.
  const outcomes = [resultA, resultB!];
  const wins = outcomes.filter((r) => r.written);
  const losses = outcomes.filter((r) => !r.written);
  expect(wins).toHaveLength(1);
  expect(losses).toHaveLength(1);
  expect(losses[0]!.written === false && losses[0]!.error?.message).toMatch(/already exists/);

  const finalScript = fs.readFileSync(healedPath, 'utf8');
  expect(finalScript).toContain(HEAL_COMPLETE_SENTINEL);
  const parsed = parseReplayScriptDetailed(finalScript);
  const winnerLabel = resultB!.written ? 'id="from-b"' : 'id="from-a"';
  expect(parsed.actions.map((a) => a.positionals[0])).toEqual([winnerLabel]);
});

// BLOCKER 4: the no-clobber protection applies to an EXPLICIT
// `--save-script=<path>` target identically to the default healed sibling —
// an explicit target is caller-DIRECTED (which path to use), never
// caller-AUTHORIZED to silently destroy an unreviewed prior healed diff
// sitting there.
test('write() refuses to clobber an existing COMPLETE artifact at an EXPLICIT --save-script=<path> target too', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-explicit-complete-clobber-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const explicitOut = path.join(root, 'flows', 'promoted.ad');
  fs.mkdirSync(path.dirname(explicitOut), { recursive: true });
  fs.writeFileSync(
    explicitOut,
    `context platform=ios device="x"\nclick id="old"\n${HEAL_COMPLETE_SENTINEL}\n`,
  );
  const before = fs.readFileSync(explicitOut, 'utf8');

  // An explicit, caller-DIRECTED target — the protection must apply here too,
  // not just the default healed sibling.
  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: explicitOut }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(false);
  expect(result.written === false && result.error?.message).toMatch(/already exists/);
  // The prior complete diff at the explicit target is untouched.
  expect(fs.readFileSync(explicitOut, 'utf8')).toBe(before);
});

// (d) an explicit --save-script=<path> to an existing file is REFUSED
// identically to the default path — behavior change: this used to succeed
// (a non-sentinel/partial file was freely overwritable at an explicit path).
test('write() now refuses an explicit --save-script=<path> pointing at an existing (non-sentinel) file too', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-explicit-out-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'explicit.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'context platform=ios device="x"\nclick id="old"\n');
  const before = fs.readFileSync(outPath, 'utf8');

  // The caller directed this path explicitly rather than defaulting to the
  // healed sibling.
  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(false);
  expect(result.written === false && result.error?.message).toMatch(/already exists/);
  expect(fs.readFileSync(outPath, 'utf8')).toBe(before);
});

// (e) the refuse-on-exist publish primitive is shared with ORDINARY
// (non-repair) recording too — no `saveScriptBoundary` at all, i.e. a plain
// `open --save-script`/`close --save-script` session, never `replay
// --save-script`. Before the maintainer-approved uniform simplification,
// this path published via a separate atomic rename-replace and silently
// overwrote an existing target; that overwrite path is gone (see the ADR's
// "Scope" note under decision 6). This is the coverage gap the reviewer
// flagged on #1235: only repair-armed (`saveScriptBoundary` set, even to 0)
// sessions were exercised above.
test('an ordinary (non-repair) recording now refuses an existing target too (behavior change: no more rename-replace overwrite)', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-ordinary-clobber-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'existing.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, 'context platform=ios device="x"\nclick id="old"\n');
  const before = fs.readFileSync(outPath, 'utf8');

  // An ordinary open/close --save-script recording, never armed via `replay
  // --save-script` — this is NOT a repair.
  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('armed', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  expect(writer.write(session)).toMatchObject({
    written: false,
    error: { details: { reason: 'script_target_exists', path: outPath } },
  });
  // The pre-existing target is left byte-for-byte unchanged — refused, not
  // clobbered.
  expect(fs.readFileSync(outPath, 'utf8')).toBe(before);
});

test('an ordinary recording returns a filesystem write failure as a typed error, never a quiet skip', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-ordinary-fs-failure-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  // The staging write of the publication is made to fail, so the failure the caller sees is the
  // filesystem's own and not an ancestry verdict. A directory the mode bits deny this user is not used
  // for that: mode bits do not bind root, so under a root caller the write would succeed and this test
  // would be reporting the host's permission model instead of the writer's error handling.
  const outPath = path.join(root, 'flow.ad');
  failScriptStagingWrite(outPath);
  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('armed', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  expect(writer.write(session)).toMatchObject({
    written: false,
    error: {
      code: 'COMMAND_FAILED',
      details: { reason: 'script_write_failed', path: outPath },
    },
  });
});

// (f) confirm the absent-target case still succeeds for ordinary recording —
// the refusal is scoped to an EXISTING target, not a blanket block.
test('an ordinary (non-repair) recording still publishes cleanly when its target does not exist yet', () => {
  const root = fs.realpathSync(mkdtempForTestSync('agent-device-script-writer-ordinary-absent-'));
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'fresh.ad');

  // Ordinary recording, not a repair.
  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('armed', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(true);
  expect(result.written && result.path).toBe(outPath);
  const parsed = parseReplayScriptDetailed(fs.readFileSync(outPath, 'utf8'));
  expect(parsed.actions.map((a) => a.positionals[0])).toEqual(['id="new"']);
  // Ordinary recording never carries the repair-only completeness sentinel.
  expect(fs.readFileSync(outPath, 'utf8')).not.toContain(HEAL_COMPLETE_SENTINEL);
});

test('close --save-script=<explicit path> re-points a defaulted-healed repair, and a write to that (absent) explicit path succeeds', () => {
  const root = fs.realpathSync(mkdtempForTestSync('agent-device-script-writer-close-explicit-'));
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const defaultedHealed = path.join(root, 'flows', 'login.healed.ad');
  const explicitOut = path.join(root, 'flows', 'promoted.ad');

  // The repair defaulted its target to the `.healed.ad` sibling.
  const session = makeRepairArmedSession('default', {
    scriptPublication: repairPublication('armed', { path: defaultedHealed }),
    actions: [action({ command: 'click', positionals: ['id="new"'] })],
  });

  // `close --save-script=<explicit path>` re-points the path (regression: it
  // used to wrongly refuse the explicit target). Refusal is now uniform
  // regardless of how the path was chosen, but a redirected session must
  // still publish cleanly to its own (absent) explicit target.
  recordActionEntry(
    session,
    {
      command: 'close',
      positionals: [],
      flags: { saveScript: explicitOut },
    },
    hostCwd,
  );
  expect(scriptTargetPath(session.scriptPublication ?? NO_SCRIPT_PUBLICATION)).toBe(explicitOut);
  // `recordActionEntry` is the low-level action recorder `close`'s handler
  // calls on its way to setting the finalize signal (Fix 2) — set here to
  // isolate this test's own concern (the retarget).
  markRepairTransactionComplete(session);

  const result = writer.write(session);
  expect(result.written).toBe(true);
  expect(result.written && result.path).toBe(explicitOut);
  const parsed = parseReplayScriptDetailed(fs.readFileSync(explicitOut, 'utf8'));
  expect(parsed.actions.some((a) => a.positionals[0] === 'id="new"')).toBe(true);
});

// --- ADR 0012 decision 6, R7 + commit semantics (Fix 2, C2): a repair-armed
// write COMMITS only when the transaction is COMPLETE (ARMED -> COMPLETE ->
// COMMITTED); an incomplete transaction ABORTS (publishes no prefix), and a
// committed one is an idempotent no-op. ---

test('C2 abort-before-complete: a repair-armed but NOT-complete write discards — no file, no prefix', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-incomplete-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  // ARMED but never COMPLETE: the plan never ran to its last executable step
  // (a `close`/`close --save-script` reached after a divergence, a daemon
  // teardown, or an idle-reap of an in-flight repair).
  const session = makeRepairArmedSession('default', {
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  const result = writer.write(session);
  expect(result).toEqual({ written: false });
  expect(fs.existsSync(path.join(root, 'sessions'))).toBe(false);
  // Not committed — teardown will tombstone it (C5a).
  expect(session.scriptPublication).toMatchObject({ kind: 'repair', status: 'armed' });
});

test('C2 commit-when-complete: a repair-armed COMPLETE write publishes and marks the session COMMITTED', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-complete-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'flow.healed.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(true);
  expect(fs.readFileSync(outPath, 'utf8')).toContain(HEAL_COMPLETE_SENTINEL);
  expect(session.scriptPublication).toMatchObject({ kind: 'repair', status: 'committed' });
});

test.skipIf(process.platform === 'win32')(
  'C2 commit-when-complete refuses an explicit output under a directory any local user can write',
  () => {
    const root = fs.realpathSync(mkdtempForTestSync('agent-device-script-writer-complete-shared-'));
    const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
    const shared = path.join(root, 'shared');
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o777);
    const session = makeRepairCompleteSession('default', {
      scriptPublication: repairPublication('complete', {
        path: path.join(shared, 'flow.healed.ad'),
      }),
      actions: [action({ command: 'click', positionals: ['id="save"'] })],
    });

    const result = writer.write(session);

    expect(result.written ? undefined : result.error?.details).toMatchObject({
      reason: 'script_ancestor_untrusted',
      exposure: 'world_writable',
      ancestor: shared,
    });
    expect(fs.readdirSync(shared)).toEqual([]);
    expect(session.scriptPublication).toMatchObject({ kind: 'repair', status: 'complete' });
  },
);

test('C2 idempotent post-commit: a second write on a COMMITTED session no-ops (no re-publish, no error)', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-idempotent-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'flow.healed.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  expect(writer.write(session).written).toBe(true);
  const firstContent = fs.readFileSync(outPath, 'utf8');
  const firstMtime = fs.statSync(outPath).mtimeMs;

  // Mutate actions to prove a re-publish WOULD change the file if it happened.
  session.actions.push(action({ command: 'click', positionals: ['id="other"'] }));
  const second = writer.write(session);
  expect(second).toEqual({ written: false });
  // The published artifact is untouched — the committed transaction never
  // re-writes (no duplicate, no corruption).
  expect(fs.readFileSync(outPath, 'utf8')).toBe(firstContent);
  expect(fs.statSync(outPath).mtimeMs).toBe(firstMtime);
});

test('write() still emits an ordinary (non-repair) recording on close without --save-script, unaffected by the commit gate', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-ordinary-unfinalized-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  // An ordinary `open --save-script` recording, not a repair — the Fix 2 gate
  // only applies to repair-armed sessions.
  const session = makeAuthoringSession('default', {
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions.map((a) => a.command)).toEqual(['click']);
});

test('write() never appends the completeness sentinel to an ordinary (non-repair) recording', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-no-sentinel-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeAuthoringSession('default', {
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  const { script } = writeAndParse(writer, session);
  expect(script).not.toContain(HEAL_COMPLETE_SENTINEL);
});

test('write() publishes atomically: no stray temp file survives a successful repair write', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-atomic-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'atomic.healed.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const session = makeRepairCompleteSession('default', {
    scriptPublication: repairPublication('complete', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  const result = writer.write(session);
  expect(result.written).toBe(true);
  // The only file left in the destination directory is the published script
  // itself — the temp hard-link was cleaned up after the exclusive `linkSync`
  // published the target, not left behind.
  expect(fs.readdirSync(path.dirname(outPath))).toEqual([path.basename(outPath)]);
  expect(fs.readFileSync(outPath, 'utf8')).toContain(HEAL_COMPLETE_SENTINEL);
});

// --- #1533: an ABORTED ordinary authoring recording publishes nothing, and the
// lifecycle alone decides that — a session handed to the writer still recording
// is refused on the strength of its terminal status ---

// A recorded longpress whose action.result carries no durationMs must recover the duration from the
// recorded positionals (last entry) when rewriting the ref to its selector chain — and must NOT
// promote a trailing junk positional into a duration, which would silently change the hold time.
test('#1533: write() publishes nothing for an aborted authoring lifecycle that is still recording', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-authoring-aborted-');
  const sessionsDir = path.join(root, 'sessions');
  const writer = new SessionScriptWriter(sessionsDir, hostCwd);
  // The production shape after `open --save-script` -> `open --save-script`:
  // the second open aborted the lifecycle AND cleared recording, then its own
  // recorded action's `--save-script` ingress set the boolean back to true.
  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('aborted'),
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  expect(writer.write(session)).toEqual({ written: false });
  expect(fs.existsSync(sessionsDir)).toBe(false);
});

test('#1533: the abort is terminal per-target too — an explicit --save-script path is not written either', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-authoring-aborted-explicit-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const outPath = path.join(root, 'flows', 'aborted.ad');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('aborted', { path: outPath }),
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  expect(writer.write(session, { force: true })).toEqual({ written: false });
  expect(fs.readdirSync(path.dirname(outPath))).toEqual([]);
});

test('#1533: an ARMED authoring recording is untouched by the abort gate', () => {
  const root = mkdtempForTestSync('agent-device-script-writer-authoring-armed-');
  const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
  const session = makeAuthoringSession('default', {
    scriptPublication: authoringPublication('armed'),
    actions: [action({ command: 'click', positionals: ['id="save"'] })],
  });

  const { parsed } = writeAndParse(writer, session);
  expect(parsed.actions.map((a) => a.command)).toEqual(['click']);
});

test.each([
  { record: undefined, replayPlanStep: false },
  { record: true, replayPlanStep: false },
  { record: true, replayPlanStep: true },
])(
  'ordinary authoring retains only authored snapshots with record=$record and replayPlanStep=$replayPlanStep',
  ({ record, replayPlanStep }) => {
    const root = mkdtempForTestSync('agent-device-script-writer-authoring-snapshot-');
    const writer = new SessionScriptWriter(path.join(root, 'sessions'), hostCwd);
    const session = makeAuthoringSession('default', {
      actions: [action({ command: 'open', positionals: ['Demo'] })],
    });
    recordActionEntry(
      session,
      {
        command: 'snapshot',
        positionals: [],
        flags: {
          record,
          snapshotInteractiveOnly: true,
        },
        interactiveObservation: !replayPlanStep,
      },
      hostCwd,
    );

    const { parsed } = writeAndParse(writer, session);
    expect(parsed.actions.map((entry) => entry.command)).toEqual(
      replayPlanStep ? ['open', 'snapshot'] : ['open'],
    );
  },
);

test('recording an open and mic play keeps the opt-in and original file path', () => {
  const writer = new SessionScriptWriter(mkdtempForTestSync('voice-script-'), hostCwd);
  const session = makeAuthoringSession('default');
  recordActionEntry(
    session,
    { command: 'open', positionals: ['Demo'], flags: { voice: true } },
    hostCwd,
  );
  recordActionEntry(
    session,
    { command: 'mic', positionals: ['play', 'fixtures/my clip.aiff'], flags: {} },
    hostCwd,
  );
  recordActionEntry(session, { command: 'open', positionals: ['Other'], flags: {} }, hostCwd);
  const { script, parsed } = writeAndParse(writer, session);
  expect(script).toContain('open "Demo" --voice');
  expect(parsed.actions[0]?.flags.voice).toBe(true);
  expect(parsed.actions[1]).toMatchObject({
    command: 'mic',
    positionals: ['play', 'fixtures/my clip.aiff'],
  });
  expect(parsed.actions[2]!.flags.voice).toBeUndefined();
});
