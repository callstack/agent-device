// The default upstream transport is judged by its URL once, at construction. A custom transport owns
// its route, so its URL is not judged.

import { afterEach, expect, test, vi } from 'vitest';
import { createDaemonProxy, type DaemonProxyOptions } from './daemon-proxy.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const health = () => new Request('https://gateway.example.test/agent-device/health');

function proxyFor(upstreamBaseUrl: string, upstreamFetch?: DaemonProxyOptions['upstreamFetch']) {
  return createDaemonProxy({
    upstreamBaseUrl,
    upstreamToken: 'daemon-secret',
    clientToken: 'client-secret',
    upstreamFetch,
  });
}

test('the default upstream refuses non-loopback http even with the client override', async () => {
  vi.stubEnv('AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT', '1');
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));

  const response = await proxyFor('http://upstream.example.test:4310').handle(health());

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    ok: false,
    code: 'INVALID_ARGS',
    error: 'Refusing to send a credential in cleartext to http://upstream.example.test:4310.',
    details: { reason: 'insecure_credential_transport' },
    hint: 'Use https, a loopback upstream, or your own upstreamFetch.',
  });
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ['a custom transport', 'http://custom.example.test', true],
  ['an HTTPS upstream', 'https://upstream.example.test', false],
  ['a loopback upstream', 'http://127.0.0.1:4310', false],
])('%s can reach the upstream', async (_label, upstreamBaseUrl, custom) => {
  const answer = async () => Response.json({ ok: true });
  vi.spyOn(globalThis, 'fetch').mockImplementation(answer);
  const proxy = proxyFor(upstreamBaseUrl, custom ? answer : undefined);

  expect((await proxy.handle(health())).status).toBe(200);
});
