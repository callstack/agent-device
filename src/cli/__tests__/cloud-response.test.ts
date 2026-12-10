import assert from 'node:assert/strict';
import { test } from 'vitest';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import { readCloudJsonResponse } from '../cloud-response.ts';
import { setupRequired } from '../connection/cloud-setup-required.ts';

const options = { origin: 'https://cloud.example', rejectedMessage: 'Cloud request rejected' };

for (const status of [401, 403]) {
  test(`cloud response ${status} remains an authentication error`, async () => {
    await assert.rejects(
      readCloudJsonResponse(new Response('private-body-secret', { status }), options),
      (error: unknown) => {
        const normalized = normalizeError(error);
        assert.equal(normalized.code, 'UNAUTHORIZED');
        assert.equal(normalized.details?.status, status);
        assert.doesNotMatch(JSON.stringify(normalized), /secret/);
        return true;
      },
    );
  });
}

for (const [status, retriable, body] of [
  [404, undefined, '{"error":"private-body-secret"}'],
  [429, true, '<html>secret</html>'],
  [503, true, '<html>secret</html>'],
] as const) {
  test(`cloud response ${status} preserves status without requesting login`, async () => {
    await assert.rejects(
      readCloudJsonResponse(new Response(body, { status }), options),
      (error: unknown) => {
        const normalized = normalizeError(error);
        assert.equal(normalized.code, 'COMMAND_FAILED');
        assert.equal(normalized.details?.status, status);
        assert.equal(normalized.retriable, retriable);
        assert.doesNotMatch(JSON.stringify(normalized), /secret|accessToken/);
        return true;
      },
    );
  });
}

test('an HTML 429 rate-limit page stays a retriable rejection', async () => {
  const page = new Response('<html>secret</html>', {
    status: 429,
    headers: { 'content-type': 'text/html' },
  });
  await assert.rejects(readCloudJsonResponse(page, options), (error: unknown) => {
    const normalized = normalizeError(error);
    assert.equal(normalized.code, 'COMMAND_FAILED');
    assert.equal(normalized.details?.status, 429);
    assert.equal(normalized.retriable, true);
    return true;
  });
});

test('cloud response keeps successful JSON and invalid JSON behavior', async () => {
  assert.deepEqual(await readCloudJsonResponse(new Response('{"ok":true}'), options), { ok: true });
  await assert.rejects(readCloudJsonResponse(new Response('{'), options), (error: unknown) => {
    assert.equal(normalizeError(error).code, 'COMMAND_FAILED');
    assert.equal(normalizeError(error).details?.status, 200);
    return true;
  });
});

test('malformed successful JSON never exposes response text through its cause', async () => {
  await assert.rejects(
    readCloudJsonResponse(new Response('private-body-secret'), options),
    (error: unknown) => {
      const normalized = normalizeError(error);
      assert.equal(normalized.code, 'COMMAND_FAILED');
      assert.equal(normalized.details?.status, 200);
      assert.doesNotMatch(JSON.stringify(normalized), /private-body-secret/);
      return true;
    },
  );
});

/**
 * A caller's own marker outranks the generic status rejection, because the status of a body the
 * reader understood is not yet the last word about the request. A body that is not JSON is read as
 * one that carries no marker, and the status still refuses the request.
 */
test('a rejected response is offered to the classifier before its status is rejected', async () => {
  const ownFailure = () => new AppError('UNAUTHORIZED', 'Own refusal.');
  const withClassifier = { ...options, classifyRejectedBody: ownFailure };

  await assert.rejects(
    readCloudJsonResponse(
      new Response(JSON.stringify({ status: 'revoked' }), { status: 401 }),
      withClassifier,
    ),
    (error: unknown) => {
      const normalized = normalizeError(error);
      assert.equal(normalized.message, 'Own refusal.');
      assert.equal(normalized.details?.status, undefined);
      return true;
    },
  );

  // The classifier saw the body and did not claim it, so the generic refusal stands, and a body that
  // is not JSON still cannot break that path.
  let seen: unknown = 'not called';
  await assert.rejects(
    readCloudJsonResponse(new Response('<html>secret</html>', { status: 503 }), {
      ...options,
      classifyRejectedBody: (parsed) => {
        seen = parsed;
        return undefined;
      },
    }),
    (error: unknown) => {
      const normalized = normalizeError(error);
      assert.equal(normalized.details?.status, 503);
      assert.equal(normalized.retriable, true);
      assert.deepEqual(seen, {});
      assert.doesNotMatch(JSON.stringify(normalized), /secret/);
      return true;
    },
  );
});

test('the setup link survives normalizeError and drops the account query', () => {
  const error = setupRequired(
    {
      error: 'setup_required',
      message: 'Finish setup.',
      setupUrl: 'https://cloud.example.test/app/settings?scope=acct_1#x',
    },
    'https://cloud.example.test',
  );
  assert.ok(error);
  const normalized = normalizeError(error);
  assert.equal(normalized.details?.setupUrl, 'https://cloud.example.test/app/settings');
  assert.equal(
    normalized.hint,
    'Finish setup, then run the command again:\nhttps://cloud.example.test/app/settings',
  );
  assert.doesNotMatch(JSON.stringify(normalized), /REDACTED/);
});
