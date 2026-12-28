import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createCloudWebDriverCapabilities } from './capabilities.ts';
import type { WebDriverClient } from './webdriver-client.ts';
import { createWebDriverInteractor } from './webdriver-interactor.ts';

/**
 * UiAutomator2 and XCUITest both carry clipboard text as base64-encoded UTF-8: they decode the
 * `content` of `mobile: setClipboard` and encode the result of `mobile: getClipboard`.
 */
const TEXT = 'Zażółć 👋';
const TEXT_BASE64 = 'WmHFvMOzxYLEhyDwn5GL';

const DRIVERS = [
  { platform: 'android', backend: 'android' },
  { platform: 'ios', backend: 'xctest' },
] as const;

function clipboardInteractor(driver: (typeof DRIVERS)[number], client: Partial<WebDriverClient>) {
  return createWebDriverInteractor({
    client: client as WebDriverClient,
    backend: driver.backend,
    capabilities: createCloudWebDriverCapabilities({
      provider: 'test',
      platform: driver.platform,
    }),
  });
}

test.for(DRIVERS)('$platform clipboard write sends base64 content', async (driver) => {
  const transcript: string[] = [];
  const interactor = clipboardInteractor(driver, {
    executeScript: async (script, args) => {
      transcript.push(`${script} ${JSON.stringify(args)}`);
    },
  });
  await interactor.writeClipboard!(TEXT);
  await interactor.writeClipboard!('');
  assert.deepEqual(transcript, [
    `mobile: setClipboard [{"content":"${TEXT_BASE64}"}]`,
    'mobile: setClipboard [{"content":""}]',
  ]);
});

test.for(DRIVERS)('$platform clipboard read decodes the base64 result', async (driver) => {
  const answers: unknown[] = [TEXT_BASE64, '', null];
  const interactor = clipboardInteractor(driver, {
    executeReadScript: async () => answers.shift(),
  });
  assert.equal(await interactor.readClipboard!(), TEXT);
  assert.equal(await interactor.readClipboard!(), '');
  assert.equal(await interactor.readClipboard!(), '');
});
