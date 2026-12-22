// A create refusal with no reason this client knows shows the server's explanation only when every
// field is plain text that reveals no credential.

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
  ['colored in parts', { message: `key \u001b[31mZq7/Lm\u001b[0m+Px4\u001b[1;33m=Rt9\u001b[m` }],
  ['split across fields', { message: 'bad key Zq7/Lm+Px4', hint: '=Rt9/Vw2+Kb' }],
])('withholds server text that echoes a credential %s', async (_label, body) => {
  const error = await refused(422, { error: 'offer_paused', ...body });
  expect(error.message).toBe(GENERIC);
  expect(error.details).toEqual({ status: 422 });
});

test.each<[string, Record<string, unknown>]>([
  ['a percent escape', { message: 'Use 50%25 less memory.' }],
  ['a percent escape split across fields', { message: 'Sessions are paused at 5%', hint: '41.' }],
  ['terminal formatting', { message: 'Use less \u001b[1mmemory\u001b[0m.' }],
  [
    'an OSC sequence split across fields',
    { message: 'Sessions are paused. \u001b]8;;https://cloud.example', hint: '\u0007Retry.' },
  ],
  ['a bidirectional control', { message: 'Offer \u202epaused\u202c until later.' }],
  ['a zero-width character', { hint: 'Pick\u200b another vendor.' }],
])('withholds all server prose when a field holds %s', async (_label, body) => {
  const error = await refused(404, { hint: 'Retry later.', ...body });
  expect(error.message).toBe(GENERIC);
  expect(error.details).toEqual({ status: 404 });
});

test('shows plain server text with a percent sign that starts no escape', async () => {
  const error = await refused(422, {
    message: 'Capacity is at 95% now.',
    hint: 'Pick another région.',
  });
  expect(error.message).toBe(`${GENERIC.slice(0, -1)}: Capacity is at 95% now.`);
  expect(error.details).toEqual({ status: 422, hint: 'Pick another région.' });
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

test.each([401, 403])('shows a bare %i reason after message and detail', async (status) => {
  const error = await refused(status, { error: 'edge_required' });
  expect(error.code).toBe('UNAUTHORIZED');
  expect(error.message).toBe(`${GENERIC.slice(0, -1)}: edge_required`);
  const explained = await refused(status, { error: 'edge_required', message: 'Use the edge.' });
  expect(explained.message).toBe(`${GENERIC.slice(0, -1)}: Use the edge.`);
  const detailed = await refused(status, { error: 'edge_required', detail: 'Use the API edge.' });
  expect(detailed.message).toBe(`${GENERIC.slice(0, -1)}: Use the API edge.`);
});

test('withholds credentials echoed in an authorization reason', async () => {
  const error = await refused(403, { error: 'private_key_echo' }, 'private_key_echo');
  expect(error.message).toBe(GENERIC);
  expect(error.details).toEqual({ status: 403 });
});
