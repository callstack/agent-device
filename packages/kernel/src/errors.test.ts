import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  AppError,
  appNotInstalledDetails,
  defaultHintForCode,
  KNOWN_APP_ERROR_CODES,
  retriableForErrorCode,
  discloseDispatch,
  discloseDispatchAfterSteps,
  discloseUnclassifiedDispatch,
  normalizeError,
  PRE_DISPATCH_REFUSAL_REASONS,
  sessionAppRequiredDetails,
  sessionOrDeviceSelectorRequiredDetails,
  throwDaemonError,
  readElementMatchCandidateRefs,
  readErrorCandidateViews,
  summarizeCommandAttemptFailures,
} from './errors.ts';

test('the pre-dispatch refusal reasons are the values consumers branch on', () => {
  const reasons = Object.entries(PRE_DISPATCH_REFUSAL_REASONS).map(([key, row]) => [
    key,
    row.reason,
  ]);
  assert.deepEqual(Object.fromEntries(reasons), {
    sessionAppRequired: 'session_app_required',
    sessionOrDeviceSelectorRequired: 'session_or_device_selector_required',
    namedSessionNotFound: 'named_session_not_found',
    appNotInstalled: 'app_not_installed',
    malformedRequest: 'malformed_request',
  });
});

for (const [label, details, code, message] of [
  [
    'sessionAppRequired',
    sessionAppRequiredDetails(),
    'INVALID_ARGS',
    'permission setting requires an active app in session',
  ],
  [
    'sessionOrDeviceSelectorRequired',
    sessionOrDeviceSelectorRequiredDetails(),
    'INVALID_ARGS',
    'clipboard requires an active session or an explicit device selector (e.g. --platform ios).',
  ],
  [
    'appNotInstalled',
    appNotInstalledDetails(),
    'APP_NOT_INSTALLED',
    'No app found matching "Maps"',
  ],
] as const) {
  test(`${label} refusal carries its reason and dispatched:no through normalize and the wire`, () => {
    const normalized = normalizeError(new AppError(code, message, details));
    assert.equal(normalized.message, message);
    assert.equal(normalized.details?.reason, details.reason);
    assert.equal(normalized.details?.dispatched, 'no');
    assert.throws(
      () => throwDaemonError(normalized),
      (error: unknown) =>
        error instanceof AppError &&
        error.details?.reason === details.reason &&
        error.details?.dispatched === 'no',
    );
  });

  test(`${label} reason survives a second normalization of the wire shape`, () => {
    const once = normalizeError(new AppError(code, message, details));
    const twice = normalizeError(new AppError(once.code, once.message, once.details));
    assert.deepEqual(twice.details, once.details);
  });
}

test('a published refusal keeps the INVALID_ARGS default hint — the reason carries the extra fact', () => {
  for (const details of [sessionAppRequiredDetails(), sessionOrDeviceSelectorRequiredDetails()]) {
    const normalized = normalizeError(new AppError('INVALID_ARGS', 'refused', details));
    assert.equal(normalized.hint, defaultHintForCode('INVALID_ARGS'));
  }
});

test('a sibling INVALID_ARGS refusal without a reason cannot activate a reason-driven consumer', () => {
  const unrelated = normalizeError(
    new AppError('INVALID_ARGS', 'clipboard requires a subcommand: read or write'),
  );
  assert.equal(unrelated.details?.reason, undefined);
  assert.equal('dispatched' in (unrelated.details ?? {}), false);
});

test('normalizeError retains redacted nested command errors through repeated normalization', () => {
  const stderr = `Launch request denied\n${'Context line\n'.repeat(50)}Underlying reason: token=private-value device locked`;
  const expected = stderr.replace('private-value', '[REDACTED]');
  const first = normalizeError(new AppError('COMMAND_FAILED', 'Launch failed', { stderr }));
  const second = normalizeError(new AppError(first.code, first.message, first.details));
  assert.equal(first.details?.stderr, expected);
  assert.equal(second.details?.stderr, expected);
});

test('readElementMatchCandidateRefs extracts refs from candidate lines', () => {
  assert.deepEqual(
    readElementMatchCandidateRefs({
      candidates: ['@e2 [button] "Follow"', '@e5-s42 [button] "Follow"', 'not a ref'],
    }),
    ['e2', 'e5'],
  );
});

test('readElementMatchCandidateRefs ignores non-string candidate details', () => {
  assert.deepEqual(readElementMatchCandidateRefs({ candidates: [{ ref: 'e2' }, 4] }), []);
  assert.deepEqual(readElementMatchCandidateRefs(undefined), []);
});

test('readErrorCandidateViews projects element matches and generation', () => {
  assert.deepEqual(
    readErrorCandidateViews({
      matches: 7,
      candidates: ['@e2 [button] "Row"'],
      refsGeneration: 42,
    }),
    [
      {
        kind: 'element-match',
        matches: 7,
        candidates: ['@e2 [button] "Row"'],
        refsGeneration: 42,
      },
    ],
  );
});

test('readErrorCandidateViews projects devices and rejects object candidates', () => {
  assert.deepEqual(
    readErrorCandidateViews({
      candidates: [{ id: 'SIM-001', name: 'iPhone 17 Pro' }],
      devices: [{ id: 'SIM-001', name: 'iPhone 17 Pro' }],
    }),
    [{ kind: 'device', devices: [{ id: 'SIM-001', name: 'iPhone 17 Pro' }] }],
  );
});

test("summarizeCommandAttemptFailures joins argv and caps each attempt's stderr", () => {
  const [summary] = summarizeCommandAttemptFailures([
    { args: ['shell', 'cmd', 'fingerprint'], stdout: 'out', stderr: 'x'.repeat(500), exitCode: 2 },
  ]);

  assert.deepEqual(summary, {
    args: 'shell cmd fingerprint',
    exitCode: 2,
    // 400 is the per-attempt budget the settings retry loops have always shipped evidence under;
    // it is pinned as a literal so a changed budget cannot move both the producer and this oracle.
    stderr: 'x'.repeat(400),
  });
});

test('summarizeCommandAttemptFailures keeps every attempt in the order it ran', () => {
  assert.deepEqual(
    summarizeCommandAttemptFailures([
      { args: ['first'], stdout: '', stderr: 'a', exitCode: 1 },
      { args: ['second'], stdout: '', stderr: 'b', exitCode: 9 },
    ]).map(({ args, exitCode }) => `${args}:${exitCode}`),
    ['first:1', 'second:9'],
  );
});

test('normalizeError keeps a producer dispatch disclosure in details and never invents one', () => {
  for (const dispatched of ['no', 'unknown'] as const) {
    const normalized = normalizeError(new AppError('COMMAND_FAILED', 'tap failed', { dispatched }));
    assert.equal(normalized.details?.dispatched, dispatched);
    assert.throws(
      () => throwDaemonError(normalized),
      (error: unknown) => error instanceof AppError && error.details?.dispatched === dispatched,
    );
  }
  const unclassified = normalizeError(new AppError('COMMAND_FAILED', 'tap failed', { x: 1 }));
  assert.equal(unclassified.details?.dispatched, undefined);
  assert.equal('dispatched' in (unclassified.details ?? {}), false);
  assert.equal(normalizeError(new AppError('DEVICE_IN_USE', 'busy')).details, undefined);
});

test('discloseDispatchAfterSteps keeps no only while no step of the series was dispatched', () => {
  const refusal = () => discloseDispatch(new AppError('COMMAND_FAILED', 'busy'), 'no');
  assert.equal((discloseDispatchAfterSteps(refusal(), 0) as AppError).details?.dispatched, 'no');
  const later = discloseDispatchAfterSteps(refusal(), 2) as AppError;
  assert.equal(later.details?.dispatched, 'unknown');
  assert.equal(later.details?.dispatchedSteps, 2);
  const nested = discloseDispatchAfterSteps(
    discloseDispatch(new AppError('COMMAND_FAILED', 'chunk 3 lost'), 'unknown', {
      dispatchedSteps: 2,
    }),
    1,
  ) as AppError;
  assert.equal(nested.details?.dispatchedSteps, 3);
  const plain = new Error('socket closed');
  assert.equal(discloseDispatchAfterSteps(plain, 4), plain);
});

test('bundled plugin errors preserve codes and details without changing subclass checks', async () => {
  const copyPath = './app-error.ts?plugin-copy';
  const { AppError: PluginError } = await import(copyPath);
  assert.notEqual(PluginError, AppError);
  const foreign = new PluginError('INVALID_ARGS', 'bad plugin profile', { provider: 'example' });
  assert.ok(foreign instanceof AppError);
  const normalized = normalizeError(foreign);
  assert.equal(normalized.code, 'INVALID_ARGS');
  assert.equal(normalized.message, 'bad plugin profile');
  assert.deepEqual(normalized.details, { provider: 'example' });
  const ordinary = Object.assign(new Error('bad plugin profile'), { code: 'INVALID_ARGS' });
  assert.equal(ordinary instanceof AppError, false);
  class SpecificError extends AppError {}
  assert.ok(new SpecificError('COMMAND_FAILED', 'specific') instanceof SpecificError);
  assert.equal(foreign instanceof SpecificError, false);
});

test('a producer verdict overwrites; the seam verdict fills only an unclassified failure', () => {
  const error = new AppError('COMMAND_FAILED', 'tap failed', { hint: 'retry' });
  assert.equal(discloseUnclassifiedDispatch(error, 'unknown'), error);
  assert.equal(error.details?.dispatched, 'unknown');
  assert.equal(discloseDispatch(error, 'no', { dispatchedSteps: 2 }), error);
  assert.deepEqual(error.details, { hint: 'retry', dispatchedSteps: 2, dispatched: 'no' });
  discloseUnclassifiedDispatch(error, 'unknown');
  assert.equal(error.details?.dispatched, 'no');
});

// hint/diagnosticId/logPath/retriable/supportedOn: what normalizeError lifts
// out of details onto the wire shape, and what it strips back out.

test('normalizeError adds default hint and strips diagnostic metadata from details', () => {
  const err = new AppError('COMMAND_FAILED', 'runner failed', {
    token: 'secret',
    hint: 'custom hint',
    diagnosticId: 'diag-1',
    logPath: '/tmp/diag.log',
    safe: 'ok',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.code, 'COMMAND_FAILED');
  assert.equal(normalized.message, 'runner failed');
  assert.equal(normalized.hint, 'custom hint');
  assert.equal(normalized.diagnosticId, 'diag-1');
  assert.equal(normalized.logPath, '/tmp/diag.log');
  assert.equal(normalized.details?.token, '[REDACTED]');
  assert.equal(normalized.details?.safe, 'ok');
  assert.equal(Object.hasOwn(normalized.details ?? {}, 'hint'), false);
});

test('normalizeError redacts and bounds a structured cause before putting it on the wire', () => {
  const cause = Object.assign(
    new Error(
      `request to https://example.com/app.apk?token=private-token failed: bearer private-token ${'x'.repeat(500)}`,
    ),
    { code: 'ECONNRESET' },
  );

  const normalized = normalizeError(
    new AppError('COMMAND_FAILED', 'The daemon failed to fetch the app source', undefined, cause),
  );

  assert.equal(normalized.cause?.code, 'ECONNRESET');
  assert.equal(normalized.cause?.message.includes('private-token'), false);
  assert.match(normalized.cause?.message ?? '', /REDACTED/);
  assert.ok((normalized.cause?.message.length ?? 0) < cause.message.length);
});

test('normalizeError lifts details.retriable to the top level and strips it from details', () => {
  const normalized = normalizeError(
    new AppError('COMMAND_FAILED', 'adb exited with code 1', {
      stderr: 'error: device offline',
      retriable: true,
    }),
  );
  assert.equal(normalized.retriable, true);
  assert.equal(Object.hasOwn(normalized.details ?? {}, 'retriable'), false);
});

test('normalizeError omits retriable when the throw site did not classify it', () => {
  const normalized = normalizeError(new AppError('COMMAND_FAILED', 'adb exited with code 1'));
  assert.equal(Object.hasOwn(normalized, 'retriable'), false);
});

// --- ADR 0012 migration step 2: divergence survives daemon -> client -> CLI/MCP ---

test('normalizeError preserves details.divergence verbatim through redaction/stripDiagnosticMeta', () => {
  const divergence = {
    version: 1 as const,
    kind: 'action-failure' as const,
    step: { index: 2, source: { path: '/tmp/flow.ad', line: 5 } },
    action: 'click "Save"',
    cause: { code: 'COMMAND_FAILED', message: 'not hittable' },
    screen: {
      state: 'available' as const,
      refsGeneration: 3,
      refs: [{ ref: 'e5', role: 'button', label: 'Save' }],
    },
    suggestions: [],
    suggestionCount: 0,
    resume: { allowed: false as const, reason: 'resume not yet supported' },
  };
  const err = new AppError('REPLAY_DIVERGENCE', 'Replay failed at step 2', {
    step: 2,
    action: 'click',
    divergence,
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.code, 'REPLAY_DIVERGENCE');
  // stripDiagnosticMeta only removes hint/diagnosticId/logPath/retriable/supportedOn.
  assert.deepEqual(normalized.details?.divergence, divergence);
  assert.equal(normalized.details?.step, 2);
});

test('normalizeError ignores a non-string details.diagnosticId/logPath/hint rather than surfacing the wrong-typed value', () => {
  const normalized = normalizeError(
    new AppError('COMMAND_FAILED', 'runner failed', {
      diagnosticId: 12345 as unknown as string,
      logPath: true as unknown as string,
      hint: [] as unknown as string,
    }),
  );
  assert.equal(normalized.diagnosticId, undefined);
  assert.equal(normalized.logPath, undefined);
  // hint falls back to the code's default once the non-string value is rejected.
  assert.equal(normalized.hint, defaultHintForCode('COMMAND_FAILED'));
});

test('normalizeError ignores a non-boolean details.retriable and falls back to the code-level default', () => {
  const normalized = normalizeError(
    new AppError('DEVICE_IN_USE', 'device busy', { retriable: 'yes' as unknown as boolean }),
  );
  assert.equal(normalized.retriable, true); // retriableForErrorCode('DEVICE_IN_USE') default, not the string.
});

test('normalizeError omits details entirely once stripping diagnostic-meta keys leaves nothing behind', () => {
  const normalized = normalizeError(
    new AppError('COMMAND_FAILED', 'runner failed', {
      hint: 'custom hint',
      diagnosticId: 'diag-1',
      logPath: '/tmp/diag.log',
      retriable: true,
      supportedOn: 'ios',
    }),
  );
  assert.equal(normalized.details, undefined);
});

// --- Cross-cutting contract: normalizeError composes retriableForErrorCode and
// defaultHintForCode exactly the way packages/daemon/src/server/request-router.ts's
// enrichDaemonError (`error.retriable ?? retriableForErrorCode(error.code)`)
// and the CLI's printHumanError expect, for every registered code. Per-code
// hint/retriability policy itself is pinned in errors-code-policy.test.ts. ---

test('normalizeError resolves the default hint and retriability for every known code when the throw site supplies neither', () => {
  for (const code of KNOWN_APP_ERROR_CODES) {
    const normalized = normalizeError(new AppError(code, `failure for ${code}`));
    assert.equal(normalized.hint, defaultHintForCode(code), code);
    assert.equal(normalized.retriable, retriableForErrorCode(code), code);
    assert.equal(
      Object.hasOwn(normalized, 'retriable'),
      retriableForErrorCode(code) !== undefined,
      code,
    );
  }
});

test('normalizeError lets an explicit details.retriable override the code-level default, even overriding DEVICE_IN_USE to false', () => {
  const normalized = normalizeError(
    new AppError('DEVICE_IN_USE', 'device busy', { retriable: false }),
  );
  assert.equal(normalized.retriable, false);
});

// maybeEnrichCommandFailedMessage / firstStderrLine: how normalizeError turns a
// raw process-exit stderr blob into (or leaves alone) the reported message.

test('normalizeError enriches generic command-failed message with stderr excerpt', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code 1', {
    exitCode: 1,
    processExitError: true,
    stderr: '\nOperation not permitted\nUnderlying error details',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'Operation not permitted');
});

test('normalizeError appends stderr excerpt to specific command-failed messages', () => {
  const err = new AppError('COMMAND_FAILED', 'Android snapshot helper did not return XML', {
    exitCode: 1,
    processExitError: true,
    stderr: 'instrumentation unavailable\n',
  });
  const normalized = normalizeError(err);
  assert.equal(
    normalized.message,
    'Android snapshot helper did not return XML: instrumentation unavailable',
  );
});

test('normalizeError does not duplicate an excerpt already present in the message', () => {
  const err = new AppError('COMMAND_FAILED', 'simctl boot failed: device is locked', {
    exitCode: 1,
    processExitError: true,
    stderr: 'device is locked\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'simctl boot failed: device is locked');
});

test('normalizeError skips simctl boilerplate wrappers in stderr', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code 1', {
    exitCode: 1,
    processExitError: true,
    stderr: [
      'An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=1):',
      'Simulator device failed to complete the requested operation.',
      'Operation not permitted',
      'Underlying error (domain=NSPOSIXErrorDomain, code=1):',
      '\tFailed to reset access',
      '\tOperation not permitted',
    ].join('\n'),
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'Operation not permitted');
});

test('normalizeError strips adb and severity prefixes from the stderr excerpt', () => {
  const err = new AppError('COMMAND_FAILED', 'adb exited with code 1', {
    exitCode: 1,
    processExitError: true,
    stderr: 'adb: error: failed to get feature set: device offline\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'failed to get feature set: device offline');
});

test('normalizeError strips a bare error prefix when appending to a curated message', () => {
  const err = new AppError('COMMAND_FAILED', 'simctl boot failed', {
    exitCode: 1,
    processExitError: true,
    stderr: 'error: device is locked\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'simctl boot failed: device is locked');
});

test('normalizeError skips a stderr line that is only a noise prefix', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code 1', {
    exitCode: 1,
    processExitError: true,
    stderr: 'xcrun: error:\nunable to find utility simctl\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'unable to find utility simctl');
});

// maybeEnrichCommandFailedMessage: gating conditions.

test('normalizeError does not enrich the message for a non-COMMAND_FAILED code, even with processExitError/stderr present', () => {
  const err = new AppError('DEVICE_NOT_FOUND', 'device vanished', {
    processExitError: true,
    stderr: 'some completely different stderr text',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'device vanished');
});

test('normalizeError does not enrich a COMMAND_FAILED message when processExitError is absent', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code 1', {
    stderr: 'Operation not permitted',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'xcrun exited with code 1');
});

test('normalizeError does not enrich a COMMAND_FAILED message when processExitError is exactly false', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code 1', {
    processExitError: false,
    stderr: 'Operation not permitted',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'xcrun exited with code 1');
});

test('normalizeError ignores a non-string details.stderr value rather than enriching the message with it', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code 1', {
    processExitError: true,
    stderr: 12345 as unknown as string,
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'xcrun exited with code 1');
});

test('normalizeError leaves the message unchanged when stderr yields no usable excerpt', () => {
  const err = new AppError('COMMAND_FAILED', 'simctl boot failed', {
    processExitError: true,
    // Every line is blank or matches a skip pattern, so firstStderrLine finds nothing.
    stderr: '\n  \nAn error was encountered processing the command (domain=X, code=1):\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'simctl boot failed');
});

// GENERIC_EXIT_MESSAGE boundary: pins `^\S+ exited with code -?\d+$` exactly —
// a single tool token, an optional leading minus, and nothing after the digits.

test('normalizeError replaces (rather than appends) for a generic exit message with a negative exit code', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code -1', {
    processExitError: true,
    stderr: 'Operation not permitted',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'Operation not permitted');
});

test('normalizeError appends (rather than replaces) when trailing text follows the exit code', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code 1 (signal 0)', {
    processExitError: true,
    stderr: 'Operation not permitted',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'xcrun exited with code 1 (signal 0): Operation not permitted');
});

test('normalizeError appends (rather than replaces) when the exit code is non-numeric', () => {
  const err = new AppError('COMMAND_FAILED', 'xcrun exited with code abc', {
    processExitError: true,
    stderr: 'Operation not permitted',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'xcrun exited with code abc: Operation not permitted');
});

test('normalizeError appends (rather than replaces) when the tool token itself contains whitespace', () => {
  const err = new AppError('COMMAND_FAILED', 'my tool exited with code 1', {
    processExitError: true,
    stderr: 'Operation not permitted',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'my tool exited with code 1: Operation not permitted');
});

// STDERR_NOISE_PREFIX boundary: the adb/xcrun/simctl and "error:" groups each
// consume only whitespace (`\s*`), never greedily eating adjacent non-whitespace
// content, and each group is independently optional.

test('normalizeError strips only the adb/xcrun/simctl token, not adjacent non-whitespace content that follows it directly', () => {
  const err = new AppError('COMMAND_FAILED', 'adb exited with code 1', {
    processExitError: true,
    stderr: 'adb:deviceOffline still not ready\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'deviceOffline still not ready');
});

test('normalizeError strips a zero-space "error:" prefix without requiring or over-consuming whitespace', () => {
  const err = new AppError('COMMAND_FAILED', 'simctl boot failed', {
    processExitError: true,
    stderr: 'error:immediate text\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'simctl boot failed: immediate text');
});

test('normalizeError trims each stderr line before prefix-matching, so leading whitespace cannot defeat the anchored noise-prefix regex', () => {
  // The leading-whitespace line must NOT be the string's first/last line: the
  // whole `details.stderr` value is `.trim()`-ed once by redaction before
  // firstStderrLine ever sees it, which would otherwise erase exactly the
  // whitespace this test needs to keep. A real skip-pattern line ahead of it
  // keeps that whitespace internal to the string.
  const err = new AppError('COMMAND_FAILED', 'simctl boot failed', {
    processExitError: true,
    stderr:
      'An error was encountered processing the command (domain=X):\n' +
      '  error: leading whitespace line\n',
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, 'simctl boot failed: leading whitespace line');
});

// firstStderrLine truncates an excerpt over 200 characters; pin both sides of
// that boundary explicitly since a passing-but-short-excerpt test can never
// exercise it.

test('normalizeError truncates a stderr excerpt over 200 characters and appends an ellipsis', () => {
  const longLine = 'x'.repeat(250);
  const err = new AppError('COMMAND_FAILED', 'simctl boot failed', {
    processExitError: true,
    stderr: `${longLine}\n`,
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, `simctl boot failed: ${'x'.repeat(200)}...`);
});

test('normalizeError leaves a stderr excerpt of exactly 200 characters untruncated', () => {
  const exactLine = 'y'.repeat(200);
  const err = new AppError('COMMAND_FAILED', 'simctl boot failed', {
    processExitError: true,
    stderr: `${exactLine}\n`,
  });
  const normalized = normalizeError(err);
  assert.equal(normalized.message, `simctl boot failed: ${exactLine}`);
});

test('normalizeError hands the caller the full hint, not its first 400 characters', () => {
  const hint = [
    'No device matched the request.',
    'context line '.repeat(40),
    'Restart the daemon, then retry.',
  ].join('\n');
  assert.ok(hint.length > 400);

  const normalized = normalizeError(
    new AppError('COMMAND_FAILED', 'daemon runtime unavailable', { hint }),
  );
  assert.equal(normalized.hint, hint);
});

test('normalizeError keeps a supportedOn list in details and lifts a legacy string', () => {
  const listed = normalizeError(
    new AppError('UNSUPPORTED_OPERATION', 'perf is not supported on this device', {
      reason: 'unsupported-provider-mode',
      supportedOn: ['local Android', 'Limrun Android'],
    }),
  );
  assert.equal(listed.supportedOn, undefined);
  assert.deepEqual(listed.details?.supportedOn, ['local Android', 'Limrun Android']);
  const legacy = normalizeError(
    new AppError('UNSUPPORTED_PLATFORM', 'Apple tools are only available on macOS', {
      supportedOn: 'macOS',
    }),
  );
  assert.equal(legacy.supportedOn, 'macOS');
  assert.equal(legacy.details?.supportedOn, undefined);
});
