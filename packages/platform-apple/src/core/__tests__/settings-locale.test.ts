import { expect, test } from 'vitest';

import { setIosSetting } from '../app-settings.ts';
import { withFakeAppleTool, type FakeAppleToolResponse } from '../../__tests__/fake-apple-tool.ts';
import { IOS_TEST_SIMULATOR } from './apple-core-stub-helpers.ts';

const BOOTED_SIM_LIST_JSON = JSON.stringify({
  devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [{ udid: 'sim-1', state: 'Booted' }] },
});
const MISSING_KEY = {
  stderr: "Error: Could not find key 'AppleLocale' in domain 'kCFPreferencesAnyApplication'.",
  exitCode: 1,
};

/** One global key as `defaults read -g <key>` prints it; an array quotes only items that need it. */
function readDefault(key: string, value: string): string {
  if (key !== 'AppleLanguages') return `${value}\n`;
  const items = value.split(',').map((item) => (/^\w+$/.test(item) ? item : `"${item}"`));
  return `(\n${items.map((item) => `    ${item}`).join(',\n')}\n)\n`;
}

const absentKey = (key: string): FakeAppleToolResponse => ({
  // A local `defaults` prints a log line before the message.
  stderr: `2026-12-18 08:00:00.000 defaults[4242:4242] \nThe domain/default pair of (kCFPreferencesAnyApplication, ${key}) does not exist\n`,
  exitCode: 1,
});

/** A simulator's global domain, driven through `simctl spawn`. */
function simulator(initial: { locale?: string; languages?: string } = {}) {
  const defaults = new Map<string, string>();
  if (initial.locale !== undefined) {
    defaults.set('AppleLanguages', initial.languages ?? 'en-US,en-IN');
    defaults.set('AppleLocale', initial.locale);
  }
  return (args: string[]): FakeAppleToolResponse => {
    if (args[0] === 'simctl' && args.includes('list')) return BOOTED_SIM_LIST_JSON;
    const spawned = args.join(' ').replace(/^simctl spawn sim-1 /, '');
    const read = /^defaults read -g (\w+)$/.exec(spawned);
    if (read) {
      const value = defaults.get(read[1]!);
      return value === undefined ? absentKey(read[1]!) : readDefault(read[1]!, value);
    }
    const write = /^defaults write -g (\w+) -(?:array|string) (\S+)$/.exec(spawned);
    if (write) {
      defaults.set(write[1]!, write[2]!);
      return '';
    }
    const remove = /^defaults delete -g (\w+)$/.exec(spawned);
    if (remove) return defaults.delete(remove[1]!) ? '' : MISSING_KEY;
    return { stderr: `unexpected xcrun args: ${args.join(' ')}`, exitCode: 1 };
  };
}

function spawnedCalls(calls: string[][]): string[] {
  return calls
    .filter((args) => args[1] === 'spawn')
    .map((args) => args.slice(3).join(' '))
    .filter((call) => !call.startsWith('defaults read '));
}

async function set(state: string) {
  return await setIosSetting(IOS_TEST_SIMULATOR, 'locale', state, undefined, undefined, {});
}

test('settings locale writes AppleLanguages as a tag and AppleLocale with an underscore', async () => {
  await withFakeAppleTool(simulator({ locale: 'en_US' }), async ({ calls }) => {
    expect(await set('zh-Hans-CN')).toMatchObject({
      locale: 'zh-Hans-CN',
      previousLocale: 'en-US',
      warnings: [expect.stringContaining('relaunch')],
    });
    expect(spawnedCalls(calls)).toEqual([
      'defaults write -g AppleLanguages -array zh-Hans-CN',
      'defaults write -g AppleLocale -string zh-Hans_CN',
    ]);
  });
});

test('settings locale writes a language-only tag without adding an underscore', async () => {
  await withFakeAppleTool(simulator(), async ({ calls }) => {
    expect(await set('en')).toMatchObject({ locale: 'en', previousLocale: null });
    expect(spawnedCalls(calls)).toEqual([
      'defaults write -g AppleLanguages -array en',
      'defaults write -g AppleLocale -string en',
    ]);
  });
});

test('settings locale reset deletes both keys and reports the locale it held', async () => {
  await withFakeAppleTool(simulator({ locale: 'en_US@rg=inzzzz' }), async ({ calls }) => {
    // Foundation's keyword is dropped so the reported locale is one settings locale accepts.
    expect(await set('reset')).toMatchObject({
      locale: null,
      previousLocale: 'en-US',
      previousLanguages: ['en-US', 'en-IN'],
    });
    expect(spawnedCalls(calls)).toEqual([
      'defaults delete -g AppleLanguages',
      'defaults delete -g AppleLocale',
    ]);
  });
});

test('settings locale reset on a simulator that holds no locale deletes nothing', async () => {
  await withFakeAppleTool(simulator(), async ({ calls }) => {
    expect(await set('reset')).toMatchObject({
      locale: null,
      previousLocale: null,
      previousLanguages: null,
    });
    expect(spawnedCalls(calls)).toEqual([]);
  });
});

test('a Foundation locale settings locale cannot take is reported as null', async () => {
  await withFakeAppleTool(simulator({ locale: 'en_US_POSIX' }), async () => {
    expect(await set('fr-FR')).toMatchObject({ locale: 'fr-FR', previousLocale: null });
  });
});

test('a failed defaults write fails the setting with the simctl output', async () => {
  const script = (args: string[]): FakeAppleToolResponse =>
    args.includes('write') ? { stderr: 'cfprefsd unavailable', exitCode: 1 } : simulator()(args);
  await withFakeAppleTool(script, async () => {
    await expect(set('en-IN')).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { stderr: 'cfprefsd unavailable' },
    });
  });
});

test('settings locale reads unquoted language items as they are', async () => {
  await withFakeAppleTool(simulator({ locale: 'fr_FR', languages: 'fr,en-US' }), async () => {
    expect(await set('reset')).toMatchObject({
      previousLocale: 'fr-FR',
      previousLanguages: ['fr', 'en-US'],
    });
  });
});

test.each([
  ['an unrelated failure', 'cfprefsd unavailable'],
  ['a missing domain', 'The domain (kCFPreferencesAnyApplication) does not exist'],
  ['a key store error', 'Could not find key store'],
  [
    'a missing-key message for another key',
    "Could not find key 'AppleKeyboards' in domain 'kCFPreferencesAnyApplication'",
  ],
])('a defaults read that fails with %s fails the setting', async (_name, stderr) => {
  // AppleLocale reads; the AppleLanguages read fails, so nothing may be written or deleted.
  const script = (args: string[]): FakeAppleToolResponse =>
    args.includes('AppleLanguages') && args.includes('read')
      ? { stderr, exitCode: 1 }
      : simulator({ locale: 'en_US' })(args);
  await withFakeAppleTool(script, async ({ calls }) => {
    for (const state of ['en-IN', 'reset']) {
      await expect(set(state)).rejects.toMatchObject({
        code: 'COMMAND_FAILED',
        message: 'Failed to read the iOS simulator locale',
      });
    }
    expect(calls.some((args) => args.includes('write') || args.includes('delete'))).toBe(false);
  });
});
