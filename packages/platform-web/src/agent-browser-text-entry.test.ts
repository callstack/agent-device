import assert from 'node:assert/strict';
import type { WebProvider } from '@agent-device/contracts/web-provider';
import { withCommandExecutorOverride } from '@agent-device/host-kit/command';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { bindTestCommandHost } from '@agent-device/test-kit';
import { expect, test, vi } from 'vitest';
import {
  agentBrowserBatchResult,
  agentBrowserJsonResult,
  withManagedAgentBrowserProvider,
} from './__tests__/test-utils.ts';

const { pause } = vi.hoisted(() => ({ pause: vi.fn((_ms: number) => {}) }));

// The real timer still runs, so an aborted signal is refused exactly as in production.
vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return {
    ...actual,
    setTimeout: async (ms: number, value: unknown, options?: { signal?: AbortSignal }) => {
      pause(ms);
      return await actual.setTimeout(0, value, options);
    },
  };
});

bindTestCommandHost();

/** The text commands and pauses of one provider call, in order. */
async function textEvents(run: (provider: WebProvider) => Promise<unknown> | undefined) {
  const events: unknown[] = [];
  const outcome = { events, error: undefined as unknown };
  const onPause = pause.getMockImplementation();
  pause.mockImplementation((ms) => {
    events.push(ms);
    onPause?.(ms);
  });
  await withManagedAgentBrowserProvider({ session: 'web-session' }, async (provider) => {
    await withCommandExecutorOverride(
      async (_command, args, options) => {
        if (args[1] === 'eval') {
          return agentBrowserJsonResult({ success: true, data: { result: 'selected' } });
        }
        if (args[2] !== '--bail') events.push(...JSON.parse(String(options.stdin)));
        return agentBrowserBatchResult(options.stdin?.toString());
      },
      async () => {
        await run(provider)?.catch((error: unknown) => {
          outcome.error = error;
        });
      },
    );
  });
  pause.mockReset();
  return outcome;
}

const type = (text: string) => ['keyboard', 'type', text];
const insert = (text: string) => ['keyboard', 'inserttext', text];
const paced = { delayMs: 25 };

test.each<[string, (provider: WebProvider) => Promise<void> | undefined, unknown[]]>([
  ['type', (web) => web.typeText('a😀b', paced), [type('a'), 25, type('😀'), 25, type('b')]],
  ['fill', (web) => web.fill(11, 22, 'ab', paced), [type('a'), 25, type('b')]],
  // The native fill replaces the old value and leaves the field focused. The rest is inserted: a
  // typed tab would move the focus, and a typed newline could submit the form.
  [
    'ref fill',
    (web) => web.fillRef?.('@e2', 'a\t\n', paced),
    [['fill', '@e2', 'a'], 25, insert('\t'), 25, insert('\n')],
  ],
  [
    'ref fill with a Windows line ending',
    (web) => web.fillRef?.('@e2', 'a\r\nb', paced),
    [['fill', '@e2', 'a'], 25, insert('\r\n'), 25, insert('b')],
  ],
  ['empty ref fill', (web) => web.fillRef?.('@e2', '', paced), [['fill', '@e2', '']]],
  ['type without a delay', (web) => web.typeText('ab', { delayMs: 0 }), [type('ab')]],
])('%s pauses only between typed characters', async (_name, run, expected) => {
  expect(await textEvents(run)).toEqual({ events: expected, error: undefined });
});

test('a cancel stops paced typing and the failure counts what was sent', async () => {
  const controller = new AbortController();
  const reason = createRequestCanceledError({ requestId: 'r1' });
  pause.mockImplementation(() => controller.abort(reason));

  const { events, error } = await textEvents((web) =>
    web.fill(11, 22, 'abc', { delayMs: 25, signal: controller.signal }),
  );

  assert.deepEqual(events, [type('a'), 25]);
  assert.ok(error instanceof AppError);
  // The click's three commands, the selection, and the first character.
  expect(error.details).toMatchObject({
    reason: reason.details?.reason,
    requestId: 'r1',
    dispatched: 'unknown',
    dispatchedSteps: 5,
  });
  assert.equal(reason.details?.dispatchedSteps, undefined);
});
