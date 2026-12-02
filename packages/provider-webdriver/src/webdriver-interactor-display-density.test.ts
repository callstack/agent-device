import { expect, test } from 'vitest';
import { createCloudWebDriverCapabilities } from './capabilities.ts';
import type { WebDriverClient } from './webdriver-client.ts';
import { createWebDriverInteractor } from './webdriver-interactor.ts';

/**
 * UiAutomator2 reports the display density in `mobile: deviceInfo`, the same on every hub that
 * runs it (BrowserStack, TestMu AI, Sauce Labs, AWS Device Farm); one dp is one pixel at 160 dpi.
 */
function interactorAnswering(info: unknown, platform: 'android' | 'ios' = 'android') {
  const scripts: string[] = [];
  const client = {
    executeReadScript: async (script: string) => {
      scripts.push(script);
      return info;
    },
  } as unknown as WebDriverClient;
  const interactor = createWebDriverInteractor({
    client,
    backend: platform === 'android' ? 'android' : 'xctest',
    capabilities: createCloudWebDriverCapabilities({ provider: 'test', platform }),
  });
  return { interactor, scripts };
}

test.each([
  { info: { displayDensity: 420 }, pixelDensity: 2.625 },
  { info: { displayDensity: '480' }, pixelDensity: 3 },
  { info: { displayDensity: 0 }, pixelDensity: undefined },
  { info: { realDisplaySize: '1080x2400' }, pixelDensity: undefined },
  { info: null, pixelDensity: undefined },
])('an Android hub answering $info reads $pixelDensity', async ({ info, pixelDensity }) => {
  const { interactor, scripts } = interactorAnswering(info);

  await expect(interactor.readDisplayDensity!()).resolves.toBe(pixelDensity);
  expect(scripts).toEqual(['mobile: deviceInfo']);
});

test('an iOS session reads no density and asks the hub nothing', async () => {
  const { interactor, scripts } = interactorAnswering({ displayDensity: 420 }, 'ios');

  await expect(interactor.readDisplayDensity!()).resolves.toBeUndefined();
  expect(scripts).toEqual([]);
});

test('the read carries the request signal inside one bounded budget', async () => {
  let seen: { signal?: AbortSignal; timeoutMs?: number } = {};
  const client = {
    executeReadScript: async (
      _script: string,
      _args: unknown[],
      options: { signal?: AbortSignal; timeoutMs?: number },
    ) => {
      seen = options;
      return { displayDensity: 420 };
    },
  } as unknown as WebDriverClient;
  const interactor = createWebDriverInteractor({
    client,
    backend: 'android',
    capabilities: createCloudWebDriverCapabilities({ provider: 'test', platform: 'android' }),
  });
  const request = new AbortController();

  await interactor.readDisplayDensity!({ signal: request.signal });
  request.abort();

  expect(seen.timeoutMs).toBe(5_000);
  expect(seen.signal?.aborted).toBe(true);
});
