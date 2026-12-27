import fs from 'node:fs';
import { ANDROID_IME_HELPER_FIXTURE_ARTIFACT } from '../../../src/__tests__/test-utils/android-ime-helper.ts';

type AndroidImeAdbResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type AndroidProviderShellState = {
  searchText: string;
  clipboardText: string;
  secureSettings: Map<string, string>;
  /** The last `settings put system user_rotation`; the scripted display reports it back. */
  userRotation: string;
};

const IME_INPUT_TEXT_ACTION = 'com.callstack.agentdevice.imehelper.ACTION_INPUT_TEXT_B64';
const IME_CLEAR_TEXT_ACTION = 'com.callstack.agentdevice.imehelper.ACTION_CLEAR_TEXT';
const IME_PACKAGE = 'com.callstack.agentdevice.imehelper';
const IME_PROTOCOL = 'android-ime-helper-v2';

/**
 * The v2 ordered acknowledgement the on-device helper prints for `am broadcast`, so scripted
 * providers answer exactly what the host parses: lengths for edits and base64 text for reads.
 */
export function androidImeBroadcastAckResult(
  args: readonly string[],
  clipboardText?: string,
): AndroidImeAdbResult | undefined {
  if (!argsStartWith(args, ['shell', 'am', 'broadcast']) || !args.includes('-p')) return undefined;
  if (args[args.indexOf('-p') + 1] !== IME_PACKAGE) return undefined;
  const action = valueAfter(args, '-a');
  if (action === IME_PACKAGE + '.ACTION_READ_CLIPBOARD_B64' && clipboardText !== undefined) {
    const encoded = Buffer.from(clipboardText).toString('base64');
    return {
      stdout: `Broadcast completed: result=1, data="text=${encoded}"\n`,
      stderr: '',
      exitCode: 0,
    };
  }
  if (action === IME_CLEAR_TEXT_ACTION) {
    return { stdout: 'Broadcast completed: result=1, data="utf16=0"\n', stderr: '', exitCode: 0 };
  }
  if (action === IME_INPUT_TEXT_ACTION) {
    const encodedText = valueAfterPair(args, '--es', 'text');
    const utf16 =
      encodedText === undefined ? 0 : Buffer.from(encodedText, 'base64').toString('utf8').length;
    return {
      stdout: `Broadcast completed: result=1, data="utf16=${utf16}"\n`,
      stderr: '',
      exitCode: 0,
    };
  }
  return { stdout: 'Broadcast completed: result=0\n', stderr: '', exitCode: 0 };
}

export function androidImeInputTextBroadcast(text: string): string[] {
  return [
    'shell',
    'am',
    'broadcast',
    '-p',
    IME_PACKAGE,
    '-a',
    IME_INPUT_TEXT_ACTION,
    '--es',
    'protocol',
    IME_PROTOCOL,
    '--es',
    'text',
    Buffer.from(text, 'utf8').toString('base64'),
  ];
}

export const androidImeClearTextBroadcast = Object.freeze([
  'shell',
  'am',
  'broadcast',
  '-p',
  IME_PACKAGE,
  '-a',
  IME_CLEAR_TEXT_ACTION,
  '--es',
  'protocol',
  IME_PROTOCOL,
]);

export function createAndroidProviderShellState(): AndroidProviderShellState {
  return {
    searchText: '',
    clipboardText: 'hello',
    secureSettings: new Map([['default_input_method', 'com.android.inputmethod.latin/.LatinIME']]),
    userRotation: '0',
  };
}

/** Models the provider-side durable test-IME state used by lifecycle integration scenarios. */
export function androidImeLifecycleAdbResult(
  key: string,
  args: readonly string[],
  state: AndroidProviderShellState | undefined,
): AndroidImeAdbResult | undefined {
  if (key === 'shell dumpsys package com.callstack.agentdevice.imehelper') {
    return {
      stdout: `Package [${IME_PACKAGE}] (0):\n    versionCode=${ANDROID_IME_HELPER_FIXTURE_ARTIFACT.manifest.versionCode}\n`,
      stderr: '',
      exitCode: 0,
    };
  }
  if (key === `shell pm path ${IME_PACKAGE}`) {
    return { stdout: `package:/data/app/${IME_PACKAGE}/base.apk\n`, stderr: '', exitCode: 0 };
  }
  if (args[0] === 'pull' && args[1] === `/data/app/${IME_PACKAGE}/base.apk` && args[2]) {
    fs.copyFileSync(ANDROID_IME_HELPER_FIXTURE_ARTIFACT.apkPath, args[2]);
    return { stdout: '1 file pulled\n', stderr: '', exitCode: 0 };
  }
  if (!state) return undefined;
  if (argsStartWith(args, ['shell', 'settings', 'get', 'secure']) && args[4]) {
    return {
      stdout: `${state.secureSettings.get(args[4]) ?? 'null'}\n`,
      stderr: '',
      exitCode: 0,
    };
  }
  if (
    argsStartWith(args, ['shell', 'ime', 'enable']) ||
    argsStartWith(args, ['shell', 'ime', 'set'])
  ) {
    return { stdout: '', stderr: '', exitCode: 0 };
  }
  return undefined;
}

/** Applies only durable IME-state mutations; the broader Android shell stays in android-world. */
export function updateAndroidProviderImeShellState(
  args: readonly string[],
  state: AndroidProviderShellState,
): boolean {
  if (argsStartWith(args, ['shell', 'settings', 'put', 'secure']) && args[4] && args[5]) {
    state.secureSettings.set(args[4], args[5]);
    return true;
  }
  if (argsStartWith(args, ['shell', 'settings', 'delete', 'secure']) && args[4]) {
    state.secureSettings.delete(args[4]);
    return true;
  }
  if (argsStartWith(args, ['shell', 'ime', 'set']) && args[3]) {
    state.secureSettings.set('default_input_method', args[3]);
    return true;
  }
  if (argsStartWith(args, ['shell', 'am', 'broadcast']) && args.includes('-p')) {
    const action = valueAfter(args, '-a');
    if (action === IME_CLEAR_TEXT_ACTION) {
      state.searchText = '';
      return true;
    }
    if (action === IME_INPUT_TEXT_ACTION) {
      const encodedText = valueAfterPair(args, '--es', 'text');
      if (encodedText !== undefined)
        state.searchText += Buffer.from(encodedText, 'base64').toString('utf8');
      return true;
    }
  }
  return false;
}

function argsStartWith(args: readonly string[], prefix: string[]): boolean {
  return prefix.every((value, index) => args[index] === value);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valueAfterPair(args: readonly string[], flag: string, key: string): string | undefined {
  for (let index = 0; index < args.length - 2; index += 1) {
    if (args[index] === flag && args[index + 1] === key) return args[index + 2];
  }
  return undefined;
}
