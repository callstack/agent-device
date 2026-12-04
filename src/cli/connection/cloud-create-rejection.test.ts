// A create refusal with no reason this client knows shows the server's explanation, sanitized for a
// terminal and withheld when any view of it reveals a credential.

import { afterEach, expect, test, vi } from 'vitest';
import { HOSTED_CONNECT_BUDGET_MS, startConnectBudget } from './hosted-readiness.ts';
import { createCloudSession } from './cloud-session-api.ts';
import { readCloudServerText } from '../cloud-response.ts';

const request = {
  platform: 'android',
  vendor: 'provider-a',
  accepts: ['agent-device-daemon'],
  maxMinutes: 15,
} as const;
const attempt = { key: 'cloud-key', observeId: () => undefined };
// A custom cloud key may hold URL-reserved characters.
const KEY = 'Zq7/Lm+Px4=Rt9/Vw2+Kb';
const GENERIC = 'Cloud session API could not create a session.';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function refused(status: number, body: unknown, accessToken = KEY) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body, { status })),
  );
  return (await createCloudSession(
    { cloudBaseUrl: 'https://cloud.example', accessToken },
    request,
    attempt,
    startConnectBudget({ totalMs: HOSTED_CONNECT_BUDGET_MS }),
  ).catch((error: unknown) => error)) as {
    code: string;
    message: string;
    details: Record<string, unknown>;
  };
}

test.each<[string, Record<string, unknown>]>([
  ['URL-encoded in the message', { message: `bad key ${encodeURIComponent(KEY)}` }],
  ['URL-encoded twice in the detail', { detail: encodeURIComponent(encodeURIComponent(KEY)) }],
  ['URL-encoded in the hint', { hint: `retry without ${encodeURIComponent(KEY.slice(0, 14))}` }],
  ['colored in parts', { message: `key \u001b[31mZq7/Lm\u001b[0m+Px4\u001b[1;33m=Rt9\u001b[m` }],
  [
    'colored and URL-encoded',
    { message: `key \u001b[31m${encodeURIComponent(KEY.slice(0, 12))}\u001b[0m` },
  ],
])('withholds server text that echoes a credential %s', async (_label, body) => {
  const error = await refused(422, { error: 'offer_paused', ...body });
  expect(error.message).toBe(GENERIC);
  expect(error.details).toEqual({ status: 422 });
});

test('an unterminated escape in one field cannot hide a colored echo in the next', async () => {
  const error = await refused(404, {
    message: 'Sessions are paused.',
    detail: 'see \u001b]8;;',
    hint: 'Zq7/Lm\u001b[0m+Px4\u001b[1m=Rt',
  });
  expect(error.message).toBe(GENERIC);
  expect(error.details).toEqual({ status: 404 });
});

test('withholds a URL-encoded key that has no letters or digits', async () => {
  const opaque = '/+=?&/+=?&';
  const error = await refused(422, { message: `bad key ${encodeURIComponent(opaque)}` }, opaque);
  expect(error.message).toBe(GENERIC);
  expect(error.details).toEqual({ status: 422 });
});

test('keeps server text whose percent escapes and colors reveal no credential', async () => {
  const error = await refused(422, { message: 'Use 50%25 less \u001b[1mmemory\u001b[0m.' });
  expect(error.message).toBe(`${GENERIC.slice(0, -1)}: Use 50%25 less  [1mmemory [0m.`);
});

test('strips bidirectional controls from the refusal text', async () => {
  const error = await refused(422, {
    message: 'Offer ‮paused‬ until ⁦later⁩.',
    hint: 'Pick‏ another vendor.',
  });
  expect(error.message).toBe(`${GENERIC.slice(0, -1)}: Offer paused until later.`);
  expect(error.details.hint).toBe('Pick another vendor.');
});

test.each([
  [404, 'COMMAND_FAILED'],
  [405, 'COMMAND_FAILED'],
  [401, 'UNAUTHORIZED'],
  [403, 'UNAUTHORIZED'],
  [410, 'COMMAND_FAILED'],
])('an unclassified %i refusal shows the server explanation', async (status, code) => {
  const error = await refused(status, { message: 'Sessions are paused.', hint: 'Retry later.' });
  expect(error.code).toBe(code);
  expect(error.message).toBe(`${GENERIC.slice(0, -1)}: Sessions are paused.`);
  expect(error.details).toEqual({ status, hint: 'Retry later.' });
});

test('an unclassified 401 still withholds a URL-encoded credential echo', async () => {
  const error = await refused(401, { message: `token ${encodeURIComponent(KEY)} expired` });
  expect(error.code).toBe('UNAUTHORIZED');
  expect(error.message).toBe(GENERIC);
  expect(error.details).toEqual({ status: 401 });
});

test('server text is cut at a code point, never inside a surrogate pair', () => {
  const text = readCloudServerText(`${'x'.repeat(499)}\u{1f600}tail`)!;
  expect(text).toBe(`${'x'.repeat(499)}\u{1f600}…`);
});
