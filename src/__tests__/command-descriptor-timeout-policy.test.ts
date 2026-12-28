import { test } from 'vitest';
import assert from 'node:assert/strict';
import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  commandDescriptors,
  resolveCommandPostActionObservationSupport,
  resolveCommandTimeoutPolicy,
} from '@agent-device/command-registry/registry';
import {
  ALERT_RUNNER_MAX_BUDGET_MS,
  MAX_ALERT_WINDOW_MS,
} from '@agent-device/contracts/alert-contract';
import { OVERLAY_BUDGET_MS } from '@agent-device/capture-kit/recording-overlay';
import {
  DEFAULT_TIMEOUT_POLICY,
  INSTALL_SOURCE_DAEMON_DEADLINE_MS,
  INSTALL_SOURCE_REQUEST_TIMEOUT_MS,
  MAX_ARMABLE_WAIT_WINDOW_MS,
  REQUEST_TIMEOUT_BUDGET_MARGIN_MS,
  resolveCommandDaemonBudgetMs,
  resolveCommandDaemonTimeoutMs,
  resolveCommandRequestTimeoutMs,
} from '@agent-device/command-registry/timeout-policy';

function settleObservationCommandNames(): string[] {
  return commandDescriptors
    .filter(
      (descriptor) => resolveCommandPostActionObservationSupport(descriptor.name) !== undefined,
    )
    .map((descriptor) => descriptor.name)
    .sort();
}

test('every public command declares a timeout policy on its descriptor', () => {
  const byName = new Map(commandDescriptors.map((descriptor) => [descriptor.name, descriptor]));
  for (const command of Object.values(PUBLIC_COMMANDS)) {
    const descriptor = byName.get(command);
    assert.ok(descriptor, `public command ${command} is missing from the descriptor registry`);
    assert.ok(descriptor.timeoutPolicy, `public command ${command} declares no timeoutPolicy`);
  }
});

test('declared timeout policies are structurally valid', () => {
  for (const descriptor of commandDescriptors) {
    const policy = descriptor.timeoutPolicy;
    assert.ok(
      policy.onTimeout === 'preserve-daemon' || policy.onTimeout === 'reset-daemon',
      `${descriptor.name}: invalid onTimeout ${String(policy.onTimeout)}`,
    );
    if (policy.envelopeMs !== 'unbounded') {
      assert.ok(
        Number.isFinite(policy.envelopeMs) && policy.envelopeMs > 0,
        `${descriptor.name}: envelopeMs must be a positive duration`,
      );
    }
    if (policy.budget.source === 'positional-parser') {
      assert.equal(
        typeof policy.budget.parser,
        'function',
        `${descriptor.name}: positional-parser budget requires a parser`,
      );
    }
  }
});

test('daemon-preserving timeout commands are a bounded, reviewed set', () => {
  // CONSERVATIVE: this list may only change in the same PR that updates it
  // here. Preserving the daemon on timeout is for commands whose dominant
  // hang mode is a blocked platform accessibility bridge — a timed-out
  // poll must not turn into a daemon reset that loses every session (#1075).
  // Interaction commands joined in #1105: their target resolution runs the
  // same capture as snapshot, and resetting the daemon on a wedged capture
  // destroyed healthy app sessions.
  // scroll/back joined in #1638: `--settle` gives them the same post-action
  // capture loop, so a wedged bridge is now their dominant hang mode too.
  // The lease route joined in #1774: those commands act on BILLED provider
  // sessions the daemon owns, so a client-side timeout must not SIGKILL the
  // daemon mid-create/mid-release and orphan them (and every other provider
  // session held).
  // record joined because a `record stop` export can outlast the envelope: a
  // reset mid-export left an ownerless open manifest that refused every later
  // `record start` on the device.
  const preserving = commandDescriptors
    .filter((descriptor) => descriptor.timeoutPolicy.onTimeout === 'preserve-daemon')
    .map((descriptor) => descriptor.name);
  assert.deepEqual(preserving.sort(), [
    'audit',
    'back',
    'click',
    'fill',
    'find',
    'gesture',
    'get',
    'hover',
    'is',
    'lease_allocate',
    'lease_heartbeat',
    'lease_release',
    'longpress',
    'press',
    'record',
    'scroll',
    'snapshot',
    'swipe',
    'type',
    'wait',
  ]);
});

test('budget sources deviating from the default are bounded, reviewed sets', () => {
  const flagBoundBudget: string[] = [];
  const flagWidenBudget: string[] = [];
  const flagMarginBudget: string[] = [];
  const positionalBudget: string[] = [];
  for (const descriptor of commandDescriptors) {
    const budget = descriptor.timeoutPolicy.budget;
    if (budget.source === 'flag') {
      const envelope = 'envelope' in budget ? budget.envelope : undefined;
      const bucket =
        envelope === 'widen'
          ? flagWidenBudget
          : envelope === 'margin'
            ? flagMarginBudget
            : flagBoundBudget;
      bucket.push(descriptor.name);
    }
    if (budget.source === 'positional-parser') {
      positionalBudget.push(descriptor.name);
    }
  }
  // --timeout bounds the request envelope for these commands only.
  assert.deepEqual(flagBoundBudget.sort(), ['snapshot']);
  // --timeout is a daemon-side startup budget on these commands (#2324, #3004); the
  // envelope keeps a margin over it so the daemon's own timeout wins the race.
  assert.deepEqual(flagMarginBudget.sort(), ['boot', 'open', 'prepare', 'replay']);
  // --timeout bounds the --settle wait on these commands (#1101); like wait's
  // positional budget it only ever widens the envelope, never shrinks it.
  assert.deepEqual(flagWidenBudget.sort(), settleObservationCommandNames());
  // wait's budget travels as a positional and must widen the envelope. So does
  // alert's, but only for its `wait` subaction (#4566).
  assert.deepEqual(positionalBudget.sort(), ['alert', 'wait']);
});

test('request envelopes deviating from the default are bounded, reviewed sets', () => {
  const EXPECTED_ENVELOPES: Record<string, number | 'unbounded'> = {
    // prepare: daemon-side runner budget (PREPARE_STARTUP_BUDGET_MS) plus the daemon-result margin.
    prepare: 270_000,
    install: 480_000,
    reinstall: 480_000,
    uninstall: 480_000,
    'install-from-source': 600_000,
    install_source: 600_000,
    // longpress: proven by the worst-case ledger test in
    // test/integration/provider-scenarios/android-longpress-ledger.test.ts.
    longpress: 320_000,
    // fold: proven by the worst-case ledger test in
    // test/integration/provider-scenarios/ios-fold.test.ts.
    fold: 255_000,
    // #1774: base allocation budget (300s) + client/daemon race margin (30s).
    lease_allocate: 330_000,
    test: 'unbounded',
  };
  for (const descriptor of commandDescriptors) {
    const expected = EXPECTED_ENVELOPES[descriptor.name] ?? 90_000;
    assert.equal(
      descriptor.timeoutPolicy.envelopeMs,
      expected,
      `${descriptor.name}: unexpected request envelope`,
    );
  }
});

// #4441 (decision 6856998913): both source-install commands carry the one source-install
// timeout policy — a 600 s client envelope with a 570 s daemon deadline derived from the
// 30 s result margin — enforced through the descriptor/request-router path.
test('install-from-source and install_source share the one source-install timeout policy', () => {
  const base = { positionals: [] as string[], flags: {} };
  assert.equal(INSTALL_SOURCE_REQUEST_TIMEOUT_MS, 600_000);
  assert.equal(INSTALL_SOURCE_DAEMON_DEADLINE_MS, 570_000);
  assert.equal(INSTALL_SOURCE_REQUEST_TIMEOUT_MS - INSTALL_SOURCE_DAEMON_DEADLINE_MS, 30_000);
  for (const command of ['install-from-source', 'install_source']) {
    const policy = resolveCommandTimeoutPolicy(command);
    assert.equal(policy.envelopeMs, INSTALL_SOURCE_REQUEST_TIMEOUT_MS, command);
    assert.equal(
      resolveCommandDaemonTimeoutMs(policy, base),
      INSTALL_SOURCE_DAEMON_DEADLINE_MS,
      command,
    );
    assert.equal(
      resolveCommandDaemonBudgetMs(policy, base),
      INSTALL_SOURCE_DAEMON_DEADLINE_MS,
      command,
    );
    assert.equal(resolveCommandRequestTimeoutMs(policy, base), 600_000, command);
    assert.equal(policy.onTimeout, 'reset-daemon', command);
  }
  // The normal install route keeps its own ledger-proven envelope and no daemon deadline.
  for (const command of ['install', 'reinstall', 'uninstall']) {
    const policy = resolveCommandTimeoutPolicy(command);
    assert.equal(policy.envelopeMs, 480_000, command);
    assert.equal(resolveCommandDaemonTimeoutMs(policy, base), undefined, command);
  }
  // Unrelated commands keep the default policy untouched.
  const fallback = resolveCommandTimeoutPolicy('snapshot');
  assert.equal(fallback.envelopeMs, 90_000);
  assert.equal(resolveCommandDaemonTimeoutMs(fallback, base), undefined);
});

test('commands outside the registry fall back to the explicit default policy', () => {
  // Matches the deleted hand lists: not listed meant default envelope and a
  // daemon reset on timeout.
  assert.equal(resolveCommandTimeoutPolicy(undefined), DEFAULT_TIMEOUT_POLICY);
  assert.equal(resolveCommandTimeoutPolicy('not-a-registered-command'), DEFAULT_TIMEOUT_POLICY);
  assert.equal(DEFAULT_TIMEOUT_POLICY.onTimeout, 'reset-daemon');
  assert.equal(DEFAULT_TIMEOUT_POLICY.envelopeMs, 90_000);
  assert.equal(DEFAULT_TIMEOUT_POLICY.budget.source, 'none');
});

test('wait request timeout extends past the user-supplied wait budget', () => {
  const base = {
    positionals: [] as string[],
    flags: {},
  };

  // Explicit budgets beyond the default envelope extend it (budget + margin).
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('wait'), {
      ...base,
      positionals: ['text', 'Ready', '180000'],
    }),
    210_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('wait'), {
      ...base,
      positionals: ['stable', '500', '120000'],
    }),
    150_000,
  );
  // Sleep waits block for their full duration and get the same treatment.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('wait'), {
      ...base,
      positionals: ['120000'],
    }),
    150_000,
  );
  // Small budgets never shrink the envelope below the default.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('wait'), {
      ...base,
      positionals: ['text', 'Ready', '5000'],
    }),
    90_000,
  );
  // No explicit budget → default envelope.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('wait'), {
      ...base,
      positionals: ['text', 'Ready'],
    }),
    90_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('wait'), { ...base }),
    90_000,
  );
});

test('wait never arms a request timer above the Node limit', () => {
  const policy = resolveCommandTimeoutPolicy('wait');
  const max = 2_147_483_647 - REQUEST_TIMEOUT_BUDGET_MARGIN_MS;
  const request = (positionals: string[]) =>
    resolveCommandRequestTimeoutMs(policy, { positionals });
  assert.equal(request([String(max)]), 2_147_483_647);
  assert.equal(request([String(max + 1)]), policy.envelopeMs);
  assert.equal(request(['text', 'Ready', String(max + 1)]), policy.envelopeMs);
});

test('interaction --settle budgets add post-action settle time on top of the normal envelope', () => {
  const base = {
    positionals: ['@e2'],
  };

  // --timeout bounds the SETTLE wait after selector resolution and the action,
  // so the envelope keeps the normal touch-command overhead and then adds the
  // settle budget plus the same safety margin used by wait.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('press'), {
      ...base,
      flags: { settle: true, timeoutMs: 120_000 },
    }),
    240_000,
  );
  // A small settle deadline still needs the normal touch-command envelope plus
  // room for post-action observation.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('fill'), {
      ...base,
      flags: { settle: true, timeoutMs: 5_000 },
    }),
    125_000,
  );
  // Longpress keeps the cold Android helper route and its 120-second maximum
  // hold inside the outer envelope.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('longpress'), {
      ...base,
      positionals: ['300', '500', '120000'],
      flags: {},
    }),
    320_000,
  );
  // Bare --settle adds its default budget after the longpress-specific base,
  // so a maximum hold still leaves room for post-action observation.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('longpress'), {
      ...base,
      flags: { settle: true },
    }),
    360_000,
  );
  // Bare timeoutMs without --settle remains wire-compatible with older touch
  // command clients: it is ignored instead of opting into settle semantics.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('press'), {
      ...base,
      flags: { timeoutMs: 120_000 },
    }),
    90_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('press'), { ...base, flags: {} }),
    90_000,
  );
});

test('snapshot uses the standard daemon request timeout with an explicit override', () => {
  const base = {
    positionals: [],
    flags: {},
  };

  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('snapshot'), { ...base }),
    90_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('snapshot'), {
      ...base,
      flags: { timeoutMs: 120_000 },
    }),
    120_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('screenshot'), { ...base }),
    90_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('install'), { ...base }),
    480_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('reinstall'), { ...base }),
    480_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('install_source'), { ...base }),
    600_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('prepare'), {
      ...base,
      positionals: ['ios-runner'],
    }),
    270_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('test'), { ...base }),
    undefined,
  );
});

test('the touch overlay budget leaves record stop room inside its request envelope', () => {
  // The recorder stop and the copies before finalization, and the playability check after the
  // overlay, are outside its budget (about 1 s for a 10-minute simulator recording), so the envelope
  // keeps a reserve for them beyond it.
  const reserveMs = 20_000;
  const envelopeMs = resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('record'), {
    positionals: ['stop'],
    flags: {},
  });
  assert.ok(envelopeMs !== undefined && OVERLAY_BUDGET_MS + reserveMs <= envelopeMs);
});

test.each([
  ['a first iOS open covers a boot and a runner build', { platform: 'ios' }, 600_000],
  ['an Android open keeps the base envelope', { platform: 'android' }, 90_000],
  ['a macOS open keeps the base envelope', { platform: 'macos' }, 90_000],
  ['an open without a platform keeps the base envelope', {}, 90_000],
  ['a --timeout on iOS replaces the default', { platform: 'ios', timeoutMs: 120_000 }, 150_000],
])('%s', (_label, flags, expected) => {
  const policy = resolveCommandTimeoutPolicy('open');
  assert.equal(resolveCommandRequestTimeoutMs(policy, { positionals: [], flags }), expected);
});

test('open and prepare startup budgets keep a client-envelope margin over the daemon deadline', () => {
  const base = { positionals: [] as string[], flags: {} };

  // A cold Simulator's first boot can take minutes (#2324): the budget reaches
  // the daemon's boot wait, and the envelope stays past it so the daemon's
  // structured boot_timeout arrives instead of a client-side daemon reset.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('open'), {
      ...base,
      flags: { timeoutMs: 600_000 },
    }),
    630_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('prepare'), {
      ...base,
      positionals: ['ios-runner'],
      flags: { timeoutMs: 600_000 },
    }),
    630_000,
  );
  // Small budgets never shrink the envelope below the command's base.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('open'), {
      ...base,
      flags: { timeoutMs: 5_000 },
    }),
    90_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('prepare'), {
      ...base,
      positionals: ['ios-runner'],
      flags: { timeoutMs: 240_000 },
    }),
    270_000,
  );
  // No budget → base envelope.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('open'), { ...base }),
    90_000,
  );

  // A --wait budget is spent before the startup budget can begin, so it extends the envelope
  // instead of being consumed by it; otherwise a 60s wait would leave a cold boot 30s of envelope
  // and end in a client-side daemon reset rather than the open's own refusal.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('open'), {
      ...base,
      flags: { waitMs: 60_000 },
    }),
    180_000,
  );
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('open'), {
      ...base,
      flags: { timeoutMs: 600_000, waitMs: 60_000 },
    }),
    720_000,
  );
  // Even a small wait keeps the margin over the base, so the open's own refusal wins the race.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('open'), {
      ...base,
      flags: { waitMs: 1_000 },
    }),
    121_000,
  );
  // Only `open` reads a wait budget; other commands' envelopes ignore it.
  assert.equal(
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('press'), {
      ...base,
      flags: { waitMs: 60_000 },
    }),
    90_000,
  );
});

test('the fixed alert request envelope stays above the largest runner alert budget', () => {
  const envelopeMs = resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('alert'), {});
  assert.ok(envelopeMs !== undefined && envelopeMs > ALERT_RUNNER_MAX_BUDGET_MS);
});

// #4566: `alert wait` polls the window its caller passed, so the request envelope has to sit above
// that window. The parser is action-aware: the same trailing number on `alert get` is the runner's
// read budget (#4540) and on `accept`/`dismiss` it is the retry window, and those keep the fixed
// envelope. A window the runtime cannot arm as a timer is classified as unhonorable, so no
// envelope is derived from it and the command refuses it before it polls anything.
test('alert wait widens the request envelope past its window while every other alert leg keeps the fixed one', () => {
  const request = (positionals: string[]) =>
    resolveCommandRequestTimeoutMs(resolveCommandTimeoutPolicy('alert'), {
      positionals,
      flags: {},
    });

  // A window past the fixed envelope extends it by the window plus the daemon-result margin.
  assert.equal(request(['wait', '120000']), 150_000);
  // The documented accepted ceiling keeps a plain timer: the envelope it derives is the Node
  // timer ceiling exactly, never a value past it that would fire after 1 ms instead.
  assert.equal(request(['wait', String(MAX_ARMABLE_WAIT_WINDOW_MS)]), 2_147_483_647);
  // A window inside the fixed envelope never shrinks it.
  assert.equal(request(['wait', '5000']), 90_000);
  // `alert wait` without a window takes the command's default, which sits inside the envelope.
  assert.equal(request(['wait']), 90_000);
  // A window the client cannot honour widens nothing: the daemon refuses it up front.
  assert.equal(request(['wait', String(MAX_ARMABLE_WAIT_WINDOW_MS + 1)]), 90_000);
  assert.equal(request(['wait', String(MAX_ALERT_WINDOW_MS)]), 90_000);
  // Only the wait leg widens. `alert get`'s number is the runner's read budget, capped at 25 s by
  // the owner, and accept/dismiss run their own retry window; both keep the fixed envelope.
  assert.equal(request(['get', '120000']), 90_000);
  assert.equal(request(['accept', '120000']), 90_000);
  assert.equal(request(['dismiss', '120000']), 90_000);
  // The bare command and an absent action read as `get`, so its number never widens the envelope.
  assert.equal(request([]), 90_000);
  assert.equal(request(['get']), 90_000);
  // The subaction is read the way the daemon reads it: case-insensitively.
  assert.equal(request(['WAIT', '120000']), 150_000);
  // A missing or malformed window is not a budget: the legs' own default answers for it.
  assert.equal(request(['wait', 'abc']), 90_000);
  assert.equal(request(['wait', '0']), 90_000);
  assert.equal(request(['wait', '-1000']), 90_000);
});

test('the alert wait result deadline the daemon admits tracks the accepted window', () => {
  // The daemon keeps the envelope's result margin, so a wait's own deadline must stay inside the
  // window it polls — otherwise the request is cut off mid-wait, which is the bug.
  const resultDeadline = (positionals: string[]) =>
    resolveCommandDaemonBudgetMs(resolveCommandTimeoutPolicy('alert'), {
      positionals,
      flags: {},
    });
  assert.equal(resultDeadline(['wait', '120000']), 120_000);
  assert.equal(resultDeadline(['get', '120000']), 60_000);
  assert.equal(resultDeadline([]), 60_000);
});
