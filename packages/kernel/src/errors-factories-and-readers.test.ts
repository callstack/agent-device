import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  AppError,
  cloudPluginRequiredError,
  createRequestDeadlineError,
  createRuntimeContractInvalidError,
  detailsAfterDispatchedSteps,
  malformedRequestDetails,
  normalizeError,
  readDiagnosticsRecordRef,
  readDispatchDisclosure,
  readErrorCandidateViews,
  requireCommandSuccess,
} from './errors.ts';

test.each([
  ['no details', undefined],
  ['nothing that lists candidates', {}],
  ['candidates and devices that are not lists', { candidates: 'e1', devices: 'SIM-001' }],
])('an error with %s offers no candidates', (_label, details) => {
  assert.deepEqual(readErrorCandidateViews(details), []);
});

test.each([
  ['no', 'no'],
  ['unknown', 'unknown'],
  ['yes', undefined],
  [true, undefined],
  [undefined, undefined],
])('a recorded dispatch of %s reads as %s', (dispatched, expected) => {
  assert.equal(readDispatchDisclosure({ dispatched }), expected);
});

test('a failure without details records no dispatch', () => {
  assert.equal(readDispatchDisclosure(undefined), undefined);
});

test('two dispatched steps before a failure without details leave the dispatch unknown', () => {
  assert.deepEqual(detailsAfterDispatchedSteps(undefined, 2), {
    dispatchedSteps: 2,
    dispatched: 'unknown',
  });
});

test('a diagnostics record locator keeps its session and request', () => {
  const locator = { session: 'default', requestId: 'req-1' };
  assert.deepEqual(readDiagnosticsRecordRef({ ...locator, extra: true }), locator);
});

test.each([
  ['logPathUnavailable', 'remote daemon, request req-1: 404'],
  ['diagnosticsRecord', { session: 'default', requestId: 'req-1' }],
] as const)('a normalized error carries %s beside its details, not inside', (field, value) => {
  const normalized = normalizeError(new AppError('COMMAND_FAILED', 'failed', { [field]: value }));

  assert.deepEqual(normalized[field], value);
  assert.equal(normalized.details, undefined);
});

// The wire shape names a field only when it is known (#939).
test.each(['cause', 'logPathUnavailable', 'diagnosticsRecord', 'supportedOn'])(
  'a normalized error without a %s does not name the field',
  (field) => {
    const normalized = normalizeError(new AppError('COMMAND_FAILED', 'failed'));

    assert.equal(Object.keys(normalized).includes(field), false);
  },
);

test('refusing a malformed request states that nothing reached a device', () => {
  assert.deepEqual(malformedRequestDetails(), { reason: 'malformed_request', dispatched: 'no' });
});

test('a broken runtime contract names itself and asks for a report', () => {
  const error = createRuntimeContractInvalidError('owner cannot open');

  assert.equal(error.code, 'COMMAND_FAILED');
  assert.equal(error.message, 'owner cannot open');
  assert.equal(error.details?.reason, 'runtime-contract-invalid');
  assert.match(String(error.details?.hint), /report the selected device and command/);
});

test('a passed request deadline is a command failure with the deadline reason', () => {
  const error = createRequestDeadlineError({ timeoutMs: 5 });

  assert.equal(error.code, 'COMMAND_FAILED');
  assert.equal(error.details?.reason, 'daemon_request_timeout');
  assert.equal(error.details?.timeoutMs, 5);
});

test('a command that answered zero passes through unchanged', () => {
  const answer = { stdout: 'ok', stderr: '', exitCode: 0 };

  assert.equal(requireCommandSuccess(answer, 'adb failed'), answer);
});

const failedAnswer = { stdout: 'out', stderr: 'boom', exitCode: 2 };

test.each([
  ['no extra details', undefined, {}],
  ['extra details', { step: 'install' }, { step: 'install' }],
  [
    'details computed from the answer',
    (answer: { exitCode: number | null }) => ({ status: answer.exitCode }),
    { status: 2 },
  ],
])('a command that failed raises its streams with %s', (_label, extra, added) => {
  assert.throws(
    () => requireCommandSuccess(failedAnswer, 'adb failed', extra),
    (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, 'COMMAND_FAILED');
      assert.equal(error.message, 'adb failed');
      assert.deepEqual(error.details, { ...failedAnswer, processExitError: true, ...added });
      return true;
    },
  );
});

test.each([
  [false, false],
  [true, true],
])('a missing cloud plugin says how to install it (booked: %s)', (booked, offersDisconnect) => {
  const error = cloudPluginRequiredError('@agent-device/limrun', booked);

  assert.equal(error.code, 'COMMAND_FAILED');
  assert.match(error.message, /@agent-device\/limrun is required/);
  assert.equal(error.details?.reason, 'cloud_plugin_required');
  assert.equal(error.details?.package, '@agent-device/limrun');
  const hint = String(error.details?.hint);
  assert.match(hint, /agent-device plugins add @agent-device\/limrun/);
  assert.equal(hint.includes('agent-device disconnect'), offersDisconnect);
});
