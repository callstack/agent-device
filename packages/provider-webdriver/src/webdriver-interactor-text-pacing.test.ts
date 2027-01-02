import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import { createCloudWebDriverCapabilities } from './capabilities.ts';
import type { WebDriverClient } from './webdriver-client.ts';
import { createWebDriverInteractor } from './webdriver-interactor.ts';

function textEntryInteractor(
  signal?: AbortSignal,
  platform: 'ios' | 'android' = 'ios',
  onRequest: (route: string) => void = () => {},
) {
  const sendKeys = vi.fn(async (_text: string) => {});
  const sendElementKeys = vi.fn(async (_id: string, _text: string) => {});
  const interactor = createWebDriverInteractor({
    client: {
      performActions: async () => onRequest('performActions'),
      releaseActions: async () => {},
      activeElementReference: async () => {
        onRequest('activeElementReference');
        return 'none';
      },
      activeElement: async () => {
        onRequest('activeElement');
        return { id: 'field', rect: { x: 0, y: 0, width: 100, height: 100 } };
      },
      clearElement: async () => onRequest('clearElement'),
      sendKeys,
      sendElementKeys,
    } as unknown as WebDriverClient,
    backend: platform === 'ios' ? 'xctest' : 'android',
    capabilities: createCloudWebDriverCapabilities({ provider: 'test', platform }),
    signal,
  });
  return { interactor, sendKeys, sendElementKeys };
}

test('on iOS type and fill send one character per request with delayMs and one request without it', async () => {
  const { interactor, sendKeys, sendElementKeys } = textEntryInteractor();
  const sends: { to: string; text: string; at: number }[] = [];
  sendKeys.mockImplementation(async (text) => {
    sends.push({ to: 'focus', text, at: performance.now() });
  });
  sendElementKeys.mockImplementation(async (id, text) => {
    sends.push({ to: id, text, at: performance.now() });
  });

  await interactor.type('a😀b', 30);
  await interactor.type('a😀b', 0);
  await interactor.fill(12, 24, 'a😀b', 30);
  await interactor.fill(12, 24, 'a😀b');

  // A paced fill addresses the field once; the rest goes to whatever holds focus.
  assert.deepEqual(
    sends.map(({ to, text }) => `${to} ${text}`),
    [
      'focus a',
      'focus 😀',
      'focus b',
      'focus a😀b',
      'field a',
      'focus 😀',
      'focus b',
      'field a😀b',
    ],
  );
  assert.ok(sends[1]!.at - sends[0]!.at >= 20);
  assert.ok(sends[2]!.at - sends[1]!.at >= 20);
  assert.ok(sends[5]!.at - sends[4]!.at >= 20);
  assert.ok(sends[6]!.at - sends[5]!.at >= 20);
});

test.each([
  { where: 'between letters', text: 'a\r\nb', chunks: ['a', '\r\n', 'b'] },
  { where: 'next to lone line breaks', text: '\r\n\n\r', chunks: ['\r\n', '\n', '\r'] },
])('on iOS a paced Windows line ending $where stays in one request', async ({ text, chunks }) => {
  const { interactor, sendKeys, sendElementKeys } = textEntryInteractor();

  await interactor.type(text, 1);
  assert.deepEqual(sendKeys.mock.calls.flat(), chunks);

  sendKeys.mockClear();
  await interactor.fill(12, 24, text, 1);
  assert.deepEqual(sendElementKeys.mock.calls, [['field', chunks[0]]]);
  assert.deepEqual(sendKeys.mock.calls.flat(), chunks.slice(1));
});

test('on Android type and fill send the whole text in one request even with delayMs', async () => {
  const { interactor, sendKeys, sendElementKeys } = textEntryInteractor(undefined, 'android');

  await interactor.type('abc', 1);
  await interactor.fill(12, 24, 'abc', 1);

  assert.deepEqual(sendKeys.mock.calls, [['abc']]);
  assert.deepEqual(sendElementKeys.mock.calls, [['field', 'abc']]);
});

test('a paced fill canceled between characters stops and counts the tap, clear, and characters', async () => {
  const controller = new AbortController();
  const reason = createRequestCanceledError({ command: 'fill' });
  const { interactor, sendKeys, sendElementKeys } = textEntryInteractor(controller.signal);
  sendKeys.mockImplementation(async (text) => {
    if (text === 'b') controller.abort(reason);
  });

  await assert.rejects(interactor.fill(12, 24, 'abcd', 1), (error: AppError) => {
    assert.equal(error.details?.reason, 'request_canceled');
    assert.equal(error.details?.command, 'fill');
    assert.equal(error.details?.dispatched, 'unknown');
    assert.equal(error.details?.dispatchedSteps, 4);
    return true;
  });

  assert.equal(sendElementKeys.mock.calls.length, 1);
  assert.equal(sendKeys.mock.calls.length, 1);
  assert.equal(reason.details?.dispatchedSteps, undefined);
});

test.each([
  { during: 'activeElementReference', text: 'abcd', dispatchedSteps: undefined },
  { during: 'activeElement', text: 'abcd', dispatchedSteps: 1 },
  { during: 'activeElement', text: '', dispatchedSteps: 1 },
  { during: 'clearElement', text: 'abcd', dispatchedSteps: 2 },
])(
  'a fill of "$text" canceled during $during sends nothing more',
  async ({ during, text, dispatchedSteps }) => {
    const controller = new AbortController();
    const routes: string[] = [];
    const { interactor, sendElementKeys } = textEntryInteractor(
      controller.signal,
      'ios',
      (route) => {
        routes.push(route);
        if (route === during) controller.abort();
      },
    );

    await assert.rejects(interactor.fill(12, 24, text), (error: AppError) => {
      assert.equal(error.details?.reason, 'request_canceled');
      assert.equal(error.details?.dispatchedSteps, dispatchedSteps);
      return true;
    });

    assert.equal(routes.at(-1), during);
    assert.equal(sendElementKeys.mock.calls.length, 0);
  },
);

test('a character the driver refuses in a paced type keeps its error and counts the ones before it', async () => {
  const { interactor, sendKeys } = textEntryInteractor();
  sendKeys.mockImplementation(async (text) => {
    if (text === 'c') throw new AppError('COMMAND_FAILED', 'keys refused', { status: 400 });
  });

  await assert.rejects(interactor.type('abcd', 1), (error: AppError) => {
    assert.equal(error.message, 'keys refused');
    assert.equal(error.details?.dispatchedSteps, 2);
    return true;
  });

  assert.equal(sendKeys.mock.calls.length, 3);
});
