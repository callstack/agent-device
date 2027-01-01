import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  CORE_SIMULATOR_INFO_PLIST,
  developerDirWithRedundantFirstLaunch,
} from '../simctl-wrapper.ts';

// The shared hermetic-xcode setup mocks this module for every suite.
vi.unmock('../simctl-wrapper.ts');

// `usr/bin/simctl` of Xcode 26.2, byte for byte: any other text keeps the wrapper.
const XCODE_26_WRAPPER = String.raw`#!/bin/bash
DEVELOPER_USR_BIN_DIR=${'$'}{0%/*}
DEVELOPER_USR_BIN_DIR=${'$'}{DEVELOPER_USR_BIN_DIR%/local/bin}
DEVELOPER_USR_BIN_DIR=${'$'}{DEVELOPER_USR_BIN_DIR%/bin}
DEVELOPER_USR_BIN_DIR=${'$'}{DEVELOPER_USR_BIN_DIR}/bin
DEVELOPER_USR_DIR=${'$'}{DEVELOPER_USR_BIN_DIR%/*}
export DEVELOPER_DIR=${'$'}{DEVELOPER_USR_DIR%/*}

EXPECTED_VERSION="1051.17.7"
CURRENT_VERSION="$(/usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/Info.plist" 2>&1)"

if [[ "${'$'}{EXPECTED_VERSION}" != "${'$'}{CURRENT_VERSION}" ]]; then
    "${'$'}{DEVELOPER_DIR}/usr/bin/xcodebuild" -runFirstLaunch >&2
fi
exec "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl" "${'$'}{@}"
`;

let developerDir: string;
beforeAll(() => {
  developerDir = fs.realpathSync(mkdtempForTestSync('agent-device-simctl-wrapper-'));
});

type Installation = {
  wrapper?: string;
  plist?: string;
};

function versionPlist(version: string): string {
  return `<plist><dict>\n\t<key>CFBundleVersion</key>\n\t<string>${version}</string>\n</dict></plist>`;
}

function missing(file: string): never {
  throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
}

function readerOf(installation: Installation): (file: string) => string {
  const texts: Record<string, string | undefined> = {
    [path.join(developerDir, 'usr/bin/simctl')]: installation.wrapper,
    [CORE_SIMULATOR_INFO_PLIST]: installation.plist,
  };
  return (file) => texts[file] ?? missing(file);
}

const NEWER_FRAMEWORK: Installation = {
  wrapper: XCODE_26_WRAPPER,
  plist: versionPlist('1174.9.2'),
};

function decide(overrides: Installation, chosenDir = developerDir) {
  return developerDirWithRedundantFirstLaunch(
    chosenDir,
    readerOf({ ...NEWER_FRAMEWORK, ...overrides }),
  );
}

test.each(['1174.9.2', '1051.17.8', '1051.18', '1051.17.7.1', '1052'])(
  'first launch is redundant when the installed framework is newer: %s',
  (version) => {
    assert.equal(decide({ plist: versionPlist(version) }), developerDir);
  },
);

test.each(['1051.17.6', '1051.9.9', '1051', '987.2', '1051.17.7', '1051.17.7.0'])(
  'the wrapper stays when the installed framework is older or equal: %s',
  (version) => {
    assert.equal(decide({ plist: versionPlist(version) }), undefined);
  },
);

test.each<[string, Installation]>([
  ['the framework is missing', { plist: undefined }],
  ['the framework has no version', { plist: '<plist><dict></dict></plist>' }],
  ['the framework version is not dotted numbers', { plist: versionPlist('1174.9b2') }],
  ['the developer dir has no wrapper', { wrapper: undefined }],
  ['the wrapper has an extra step', { wrapper: `${XCODE_26_WRAPPER}echo done\n` }],
  ['the wrapper expects no version', { wrapper: XCODE_26_WRAPPER.replace('"1051.17.7"', '""') }],
])('the wrapper stays when %s', (_name, installation) => {
  assert.equal(decide(installation), undefined);
});

test('the wrapper stays when the framework version cannot be read', () => {
  const readText = readerOf(NEWER_FRAMEWORK);
  const unreadable = (file: string) => {
    if (file !== CORE_SIMULATOR_INFO_PLIST) return readText(file);
    throw Object.assign(new Error(`EACCES: ${file}`), { code: 'EACCES' });
  };
  assert.equal(developerDirWithRedundantFirstLaunch(developerDir, unreadable), undefined);
});

test('the wrapper stays for a relative DEVELOPER_DIR', () => {
  assert.equal(decide({}, 'Xcode.app'), undefined);
});

test('the next call notices a framework change', () => {
  assert.equal(decide({}), developerDir);
  assert.equal(decide({ plist: versionPlist('1048') }), undefined);
  assert.equal(decide({}), developerDir);
});
