import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import {
  buildRunnerResponseError,
  decodeRunnerResponseBody,
  isRunnerResponseOk,
  readRunnerResponseData,
} from '../runner-contract.ts';

// A body cut off mid-write: the shape a runner that died while answering leaves behind.
const TRUNCATED_BODY = '{"ok":true,"data":{"nodes":[{"label":"Sign In"';

describe('decodeRunnerResponseBody', () => {
  test('decodes the runner envelope', () => {
    assert.deepEqual(decodeRunnerResponseBody('{"ok":true,"data":{"tapped":true}}'), {
      ok: true,
      data: { tapped: true },
    });
  });

  test('rejects a truncated body instead of reading a reply out of it', () => {
    assert.throws(
      () => decodeRunnerResponseBody(TRUNCATED_BODY),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === 'COMMAND_FAILED' &&
        error.message === 'Invalid runner response' &&
        error.details?.text === TRUNCATED_BODY,
    );
  });

  test('refuses a JSON body that is not an envelope instead of inventing one', () => {
    // A JSON scalar is not something the runner's encoder emits. Reading it as an empty reply would
    // count as an answer and discharge a command the runner may still be executing.
    for (const body of ['null', '42', '"ok"']) {
      assert.throws(
        () => decodeRunnerResponseBody(body),
        (error: unknown) =>
          error instanceof AppError && error.message === 'Invalid runner response',
        body,
      );
    }
  });

  test('refuses a bare-array body for the same reason', () => {
    assert.throws(
      () => decodeRunnerResponseBody('[]'),
      (error: unknown) => error instanceof AppError && error.message === 'Invalid runner response',
    );
  });
});

describe('isRunnerResponseOk', () => {
  test('accepts only the boolean true the runner sends', () => {
    assert.equal(isRunnerResponseOk({ ok: true }), true);
    assert.equal(isRunnerResponseOk({ ok: false }), false);
    assert.equal(isRunnerResponseOk({}), false);
    // Stringly-typed truthiness would let a proxy or a wedged socket answer for the runner.
    assert.equal(isRunnerResponseOk({ ok: 'true' }), false);
    assert.equal(isRunnerResponseOk({ ok: 1 }), false);
  });
});

describe('readRunnerResponseData', () => {
  test('reads only an object data payload', () => {
    assert.deepEqual(readRunnerResponseData({ ok: true, data: { tapped: true } }), {
      tapped: true,
    });
    assert.deepEqual(readRunnerResponseData({ ok: true }), {});
    assert.deepEqual(readRunnerResponseData({ ok: true, data: null }), {});
    assert.deepEqual(readRunnerResponseData({ ok: true, data: [] }), {});
    assert.deepEqual(readRunnerResponseData({ ok: true, data: 'tapped' }), {});
  });
});

describe('buildRunnerResponseError', () => {
  test('carries the payload, the runner hint, and the classified code', () => {
    const error = buildRunnerResponseError(
      {
        ok: false,
        error: {
          code: 'RUNNER_BUSY',
          message: 'Main thread is busy',
          hint: 'Retry after it drains',
        },
      },
      '/tmp/runner.log',
    );

    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'COMMAND_FAILED');
    assert.equal(error.message, 'Main thread is busy');
    assert.equal(error.details?.hint, 'Retry after it drains');
    assert.equal(error.details?.logPath, '/tmp/runner.log');
    assert.equal(error.details?.retriable, true);
    assert.deepEqual((error.details as { runner?: unknown }).runner, {
      ok: false,
      error: { code: 'RUNNER_BUSY', message: 'Main thread is busy', hint: 'Retry after it drains' },
    });
  });

  test('keeps a missing runner message as a generic runner error', () => {
    const error = buildRunnerResponseError({ ok: false, error: {} });
    assert.equal(error.message, 'Runner error');
    assert.equal(error.details?.hint, undefined);
  });
});

test('native audit availability travels as the runner code, with no published reason', () => {
  const message = 'Native accessibility audit requires iOS 17+';
  const unsupported = buildRunnerResponseError({
    ok: false,
    error: { code: 'NATIVE_AUDIT_UNAVAILABLE', message },
  });
  assert.equal(unsupported.code, 'UNSUPPORTED_OPERATION');
  assert.equal(unsupported.details?.runnerErrorCode, 'NATIVE_AUDIT_UNAVAILABLE');
  assert.equal(unsupported.details?.reason, undefined);
  const untyped = buildRunnerResponseError({ ok: false, error: { message } });
  assert.equal(untyped.code, 'COMMAND_FAILED');
  assert.equal(untyped.details?.reason, undefined);
});

test('an audit a system alert blocked keeps the runner hint and proves no effect', () => {
  const hint =
    'Run agent-device alert accept or agent-device alert dismiss, then run agent-device audit again.';
  const blocked = buildRunnerResponseError({
    ok: false,
    error: {
      code: 'NATIVE_AUDIT_BLOCKED_BY_ALERT',
      message:
        'A system alert covers the app, so the accessibility audit did not run: Allow location?',
      hint,
    },
  });
  assert.equal(blocked.code, 'COMMAND_FAILED');
  assert.equal(blocked.details?.reason, 'native_audit_blocked_by_alert');
  assert.equal(blocked.details?.dispatched, 'no');
  assert.equal(blocked.details?.hint, hint);
});

test('an alert choice refusal publishes its typed reason, the alert title and its buttons', () => {
  for (const [code, reason] of [
    ['ALERT_BUTTON_NOT_FOUND', 'alert_button_not_found'],
    ['ALERT_BUTTON_AMBIGUOUS', 'alert_button_ambiguous'],
  ] as const) {
    const refusal = buildRunnerResponseError({
      ok: false,
      error: {
        code,
        message: 'alert accept recognized no button label',
        alertTitle: '„Runner“ möchte dir Mitteilungen senden',
        alertButtons: ['Nicht erlauben', 'Erlauben', 7],
      },
    });
    assert.equal(refusal.details?.reason, reason);
    assert.equal(refusal.details?.dispatched, 'no');
    assert.equal(refusal.details?.alertTitle, '„Runner“ möchte dir Mitteilungen senden');
    assert.deepEqual(refusal.details?.alertButtons, ['Nicht erlauben', 'Erlauben']);
  }
  const other = buildRunnerResponseError({
    ok: false,
    error: { code: 'ALERT_UNRESOLVED', message: 'unreadable', alertButtons: ['OK'] },
  });
  assert.equal(other.details?.alertButtons, undefined);
});

test('VoiceOver refuses to read while it cannot verify the session app owns the screen', () => {
  const code = 'VOICEOVER_APP_NOT_FOREGROUND';
  const error = buildRunnerResponseError({
    ok: false,
    error: { code, message: 'VoiceOver refused' },
  });
  assert.equal(error.code, 'COMMAND_FAILED');
  assert.equal(error.details?.runnerErrorCode, code);
  assert.equal(error.details?.reason, 'voiceover_app_not_foreground');
  assert.equal(error.details?.dispatched, 'no');
});

describe('back bar titles', () => {
  const titles = { barTitleBefore: 'Product', barTitleAfter: 'Automation' };
  const refusal = (code: string, error: object) =>
    buildRunnerResponseError({ ok: false, error: { code, message: 'back', ...error } }).details;

  test('an unverified back publishes the title before and after the tap', () => {
    const details = refusal('BACK_SWIPE_UNVERIFIED', titles);
    assert.equal(details?.reason, 'back_swipe_unverified');
    assert.equal(details?.barTitleBefore, 'Product');
    assert.equal(details?.barTitleAfter, 'Automation');
  });

  test('another code, or a missing title, publishes neither', () => {
    for (const details of [
      refusal('BACK_SWIPE_NO_CHANGE', titles),
      refusal('BACK_SWIPE_UNVERIFIED', { barTitleBefore: 'Product' }),
    ]) {
      assert.equal(details !== undefined && 'barTitleBefore' in details, false);
      assert.equal(details !== undefined && 'barTitleAfter' in details, false);
    }
  });
});

describe('text entry mismatch details', () => {
  const mismatch = { expected: '1234567', actual: '12345', before: '' };
  const refusal = (
    code: string,
    error: object,
    diagnostics?: Parameters<typeof buildRunnerResponseError>[2],
  ) =>
    buildRunnerResponseError(
      { ok: false, error: { code, message: 'text entry read-back did not match', ...error } },
      undefined,
      diagnostics,
    ).details;

  test('TEXT_ENTRY_MISMATCH publishes expected, actual, and before', () => {
    const details = refusal('TEXT_ENTRY_MISMATCH', mismatch);
    assert.equal(details?.runnerErrorCode, 'TEXT_ENTRY_MISMATCH');
    assert.equal(details?.expected, '1234567');
    assert.equal(details?.actual, '12345');
    assert.equal(details?.before, '');
  });

  test('TEXT_ENTRY_MISMATCH scrubs expected, actual, and before through diagnostics.scrubText', () => {
    const details = refusal(
      'TEXT_ENTRY_MISMATCH',
      { expected: 'tok-1234567', actual: 'tok-12345', before: 'tok-old' },
      {
        scrubText: (value) => value.replaceAll('tok-', '[SCRUBBED]-'),
        scrubPayload: (payload) => payload,
      },
    );
    assert.equal(details?.expected, '[SCRUBBED]-1234567');
    assert.equal(details?.actual, '[SCRUBBED]-12345');
    assert.equal(details?.before, '[SCRUBBED]-old');
  });

  test('another code, or an incomplete triple, publishes none of the three fields', () => {
    for (const details of [
      refusal('TEXT_INPUT_COMMIT_NOT_OBSERVED', mismatch),
      refusal('TEXT_ENTRY_MISMATCH', { expected: '1234567', actual: '12345' }),
      refusal('TEXT_ENTRY_MISMATCH', { expected: '1234567', actual: '12345', before: 0 }),
    ]) {
      assert.equal(details !== undefined && 'expected' in details, false);
      assert.equal(details !== undefined && 'actual' in details, false);
      assert.equal(details !== undefined && 'before' in details, false);
    }
  });
});
