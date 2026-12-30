import { afterEach, expect, test, vi } from 'vitest';
import { buildMachine } from './cloud-build.ts';

const quote = { quoteId: 'q', builder: 'fake', funding: 'credit', maxUsdMicros: 1, maxMinutes: 1 };

afterEach(() => {
  vi.useRealTimers();
});

test.each([
  { method: 'POST', attempts: [0, 2_000, 4_000, 6_000, 8_000] },
  { method: 'DELETE', attempts: [0, 1_000] },
])('waits only between unanswered $method attempts', async ({ method, attempts }) => {
  vi.useFakeTimers({ now: 0 });
  const sent: number[] = [];
  const keys = new Set<string | undefined>();
  const started = vi.fn();
  const ended = vi.fn();
  const machine = buildMachine(
    async (verb, path, request) => {
      request?.onSend?.();
      if (verb === method && (path === '' || path === '/machine')) {
        sent.push(Date.now());
        keys.add(request?.key);
        throw new TypeError('connection dropped');
      }
      const access = { apiUrl: 'https://machine.example', token: 'fake' };
      return {
        status: 200,
        origin: 'https://cloud.example',
        body: { id: 'machine', status: 'ready', access },
      };
    },
    quote,
    { signal: new AbortController().signal, started, ended },
  );
  const result = machine.use(async () => 'built').catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  expect(sent).toEqual(attempts);
  expect(Date.now()).toBe(attempts.at(-1));
  expect(ended).not.toHaveBeenCalled();
  if (method === 'POST') {
    expect(started).not.toHaveBeenCalled();
    expect(keys.size).toBe(1);
    expect(keys.has(undefined)).toBe(false);
    expect(await result).toMatchObject({
      code: 'COMMAND_FAILED',
      message: 'DeviceRouter did not confirm the machine.',
    });
  } else {
    expect(await result).toBe('built');
  }
});
