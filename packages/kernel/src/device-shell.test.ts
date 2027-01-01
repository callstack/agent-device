import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  assertDeviceShellArgv,
  deviceShellArgv,
  deviceShellExecutableOf,
  relayDeviceShellArgvWithOptions,
  relayDeviceShellArgvWithoutOptions,
  shellFragment,
} from './device-shell.ts';

const UNGUARDED = expect.objectContaining({
  code: 'INVALID_ARGS',
  details: expect.objectContaining({ reason: 'unguarded-device-shell-argv' }),
});

/** What `hdc` sends to the device shell: `SplitOptionAndCommand` in its `src/host/main.cpp`. */
function hdcCommandLine(words: readonly string[]): string {
  return words.map((word) => (word.includes(' ') ? `"${word}"` : word)).join(' ');
}

describe('deviceShellArgv', () => {
  it('renders safe words byte-identical and quotes injection vectors', () => {
    expect(deviceShellArgv('adb', 'shell', ['am', 'force-stop', 'com.example.app'])).toEqual([
      'shell',
      'am',
      'force-stop',
      'com.example.app',
    ]);
    expect(deviceShellArgv('adb', 'shell', ['input', 'text', 'hi; rm -rf / "$(id)"'])).toEqual([
      'shell',
      'input',
      'text',
      `'hi; rm -rf / "$(id)"'`,
    ]);
  });

  it('renders numbers, fragments, and a transport prefix', () => {
    expect(
      deviceShellArgv(
        'adb',
        'exec-out',
        ['input', 'tap', 10, 20.5, shellFragment('| head -c 1')],
        ['-s', 'emulator-5554'],
      ),
    ).toEqual(['-s', 'emulator-5554', 'exec-out', 'input', 'tap', '10', '20.5', '| head -c 1']);
  });

  it('quotes an empty word so the device shell receives an explicit empty argument', () => {
    expect(deviceShellArgv('adb', 'shell', ['settings', 'put', 'ns', 'key', ''])).toEqual([
      'shell',
      'settings',
      'put',
      'ns',
      'key',
      "''",
    ]);
  });

  it.skipIf(process.platform === 'win32')('carries every word through HDC to a shell', () => {
    const marks = [...'\t\n~*?[]{}\';&|<>()#!$`"\\%=-'];
    const words = [
      ...marks,
      ...marks.map((mark) => `a${mark}b`),
      ...marks.map((mark) => `a ${mark} b`),
      ' ',
      '--flag',
      '$HOME',
      '$(echo x)',
      `a b-c 😀中 ;$"'`,
    ];
    const [, ...rendered] = deviceShellArgv('hdc', 'shell', ['printf', String.raw`%s\0`, ...words]);
    const output = execFileSync('sh', ['-c', hdcCommandLine(rendered)], { encoding: 'utf8' });
    expect(output.split('\0').slice(0, -1)).toEqual(words);
  });

  it('escapes what HDC double-quoting leaves live instead of quoting around it', () => {
    expect(
      deviceShellArgv('hdc', 'shell', ['am', 'force-stop', 'com.example.app'], ['-t', 'target']),
    ).toEqual(['-t', 'target', 'shell', 'am', 'force-stop', 'com.example.app']);
    expect(
      deviceShellArgv('hdc', 'shell', [
        'uitest',
        'uiInput',
        'inputText',
        307,
        1334,
        'a;b $(id) \'q\' "d" `tick` |wc > /tmp/harm-pwned',
      ]),
    ).toEqual([
      'shell',
      'uitest',
      'uiInput',
      'inputText',
      '307',
      '1334',
      'a;b \\$(id) \'q\' \\"d\\" \\`tick\\` |wc > /tmp/harm-pwned',
    ]);
    expect(deviceShellArgv('hdc', 'shell', [String.raw`C:\Users\me\app.apk`])).toEqual([
      'shell',
      String.raw`'C:\Users\me\app.apk'`,
    ]);
  });

  it('refuses a shell fragment on the HDC transport, which cannot carry a script', () => {
    expect(() => deviceShellArgv('hdc', 'shell', [shellFragment('hilog | tail -n 1')])).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGS',
        details: expect.objectContaining({ reason: 'hdc-shell-fragment-unsupported' }),
      }),
    );
  });

  it('refuses an empty word on the HDC transport, which drops it on the way to the device', () => {
    expect(() =>
      deviceShellArgv('hdc', 'shell', ['uitest', 'uiInput', 'inputText', 1, 2, '']),
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGS',
        details: expect.objectContaining({
          reason: 'hdc-empty-word-unsupported',
          hint: expect.any(String),
        }),
      }),
    );
  });
});

describe('assertDeviceShellArgv', () => {
  it('accepts non-shell argv and argv minted by deviceShellArgv', () => {
    expect(() => assertDeviceShellArgv(['install', '-r', 'app.apk'], 'test')).not.toThrow();
    expect(() =>
      assertDeviceShellArgv(deviceShellArgv('adb', 'shell', ['id']), 'test'),
    ).not.toThrow();
    expect(() =>
      assertDeviceShellArgv(deviceShellArgv('adb', 'shell', ['id'], ['-s', 'serial']), 'test'),
    ).not.toThrow();
  });

  it('refuses a literal, variable-built, or plainly copied device-shell argv', () => {
    const subcommand = 'shell';
    const variableBuilt = [subcommand, 'input', 'text', 'x; reboot'];
    const copied = [...deviceShellArgv('adb', 'shell', ['id'])];
    for (const args of [['shell', 'id'], ['exec-out', 'screencap', '-p'], variableBuilt, copied]) {
      expect(() => assertDeviceShellArgv(args, 'test')).toThrow(UNGUARDED);
      expect(() => assertDeviceShellArgv(args, 'test')).toThrow(/deviceShellArgv/);
    }
  });

  it('keeps a minted command accepted after any number of other mints', () => {
    const constant = deviceShellArgv('adb', 'shell', ['dumpsys', 'window', 'windows']);
    for (let index = 0; index < 5_000; index += 1)
      deviceShellArgv('adb', 'shell', ['input', 'tap', index]);
    expect(() => assertDeviceShellArgv(constant, 'test')).not.toThrow();
  });

  it('keeps a command minted with its transport addressing after a transport removes it', () => {
    const addressed = deviceShellArgv(
      'adb',
      'shell',
      ['id'],
      ['-P', '15037', '-s', 'emulator-5554'],
    );
    const adopted = relayDeviceShellArgvWithoutOptions(addressed, 2, 2);
    expect(adopted).toEqual(['-P', '15037', 'shell', 'id']);
    expect(() => assertDeviceShellArgv(adopted, 'test')).not.toThrow();
    const payload = relayDeviceShellArgvWithoutOptions(adopted, 0, 2);
    expect(payload).toEqual(['shell', 'id']);
    expect(() => assertDeviceShellArgv(payload, 'test')).not.toThrow();
  });

  it('keeps a command minted when a transport lowers addressing in front of it', () => {
    const lowered = relayDeviceShellArgvWithOptions(
      ['-s', 'emulator-5554'],
      deviceShellArgv('adb', 'shell', ['id'], ['wait-for-device']),
    );
    expect(lowered).toEqual(['-s', 'emulator-5554', 'wait-for-device', 'shell', 'id']);
    expect(() => assertDeviceShellArgv(lowered, 'test')).not.toThrow();
    expect(relayDeviceShellArgvWithoutOptions(lowered, 0, 3)).toEqual(['shell', 'id']);
    expect(() =>
      assertDeviceShellArgv(relayDeviceShellArgvWithoutOptions(lowered, 0, 3), 'test'),
    ).not.toThrow();
    const raw = ['shell', 'am start -n x;id'];
    expect(() =>
      assertDeviceShellArgv(relayDeviceShellArgvWithOptions(['-s', 'emulator-5554'], raw), 'test'),
    ).toThrow(UNGUARDED);
  });

  it('refuses a relay that reaches the device command, and one that never had a minted command', () => {
    const addressed = deviceShellArgv('adb', 'shell', ['id'], ['-s', 'emulator-5554']);
    const truncated = relayDeviceShellArgvWithoutOptions(addressed, 3, 1);
    expect(() => assertDeviceShellArgv(truncated, 'test')).toThrow(UNGUARDED);
    const raw = ['-s', 'emulator-5554', 'shell', 'whoami'];
    expect(() =>
      assertDeviceShellArgv(relayDeviceShellArgvWithoutOptions(raw, 0, 2), 'test'),
    ).toThrow(UNGUARDED);
  });
});

describe('deviceShellExecutableOf', () => {
  it('names adb and hdc by basename, ignoring path and Windows extensions', () => {
    expect(deviceShellExecutableOf('adb')).toBe('adb');
    expect(deviceShellExecutableOf('/opt/sdk/platform-tools/adb.exe')).toBe('adb');
    expect(deviceShellExecutableOf(String.raw`C:\sdk\hdc.EXE`)).toBe('hdc');
    expect(deviceShellExecutableOf('xcrun')).toBeUndefined();
    expect(deviceShellExecutableOf('/usr/bin/adbx')).toBeUndefined();
  });
});
