import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, test, vi } from 'vitest';
import { mkdtempForTestSync } from '@agent-device/test-kit';
import {
  CORE_SIMULATOR_INFO_PLIST,
  CORE_SIMULATOR_SIMCTL,
  developerDirWithRedundantFirstLaunch,
  type SimctlWrapperFiles,
} from '../simctl-wrapper.ts';

// The shared hermetic-xcode setup mocks this module for every suite.
vi.unmock('../simctl-wrapper.ts');

// `usr/bin/simctl` of Xcode 26.2, byte for byte.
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
  binary?: { file?: boolean; uid?: number; mode?: number };
};

function versionPlist(version: string): string {
  return `<plist><dict>\n\t<key>CFBundleVersion</key>\n\t<string>${version}</string>\n</dict></plist>`;
}

function missing(file: string): never {
  throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
}

function filesOf(installation: Installation): SimctlWrapperFiles {
  const texts: Record<string, string | undefined> = {
    [path.join(developerDir, 'usr/bin/simctl')]: installation.wrapper,
    [CORE_SIMULATOR_INFO_PLIST]: installation.plist,
  };
  return {
    readText: (file) => texts[file] ?? missing(file),
    lstat: (file) => {
      const binary = installation.binary;
      if (!binary || file !== CORE_SIMULATOR_SIMCTL) return missing(file);
      const { file: isFile = true, uid = 0, mode = 0o100755 } = binary;
      return { isFile: () => isFile, uid, mode };
    },
  };
}

const NEWER_FRAMEWORK: Installation = {
  wrapper: XCODE_26_WRAPPER,
  plist: versionPlist('1174.9.2'),
  binary: {},
};

function decide(overrides: Installation, chosenDir = developerDir) {
  return developerDirWithRedundantFirstLaunch(
    chosenDir,
    filesOf({ ...NEWER_FRAMEWORK, ...overrides }),
  );
}

test('the fixture is the wrapper that Xcode ships', () => {
  const digest = createHash('sha256').update(XCODE_26_WRAPPER).digest('hex');
  assert.equal(digest, 'fba03b3929f71f3b922a01ec2903bd1f36c067cad22d56e072dc86e98bce204e');
});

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
  ['the framework is missing', { plist: undefined, binary: undefined }],
  ['the framework has no version', { plist: '<plist><dict></dict></plist>' }],
  ['the framework version is not dotted numbers', { plist: versionPlist('1174.9b2') }],
  ['the developer dir has no wrapper', { wrapper: undefined }],
  ['the wrapper has an extra step', { wrapper: `${XCODE_26_WRAPPER}echo done\n` }],
  ['the wrapper expects no version', { wrapper: XCODE_26_WRAPPER.replace('"1051.17.7"', '""') }],
  ['the binary is missing', { binary: undefined }],
  ['the binary is a link', { binary: { file: false } }],
  ['the binary has another owner', { binary: { uid: 501 } }],
  ['the binary is group-writable', { binary: { mode: 0o100775 } }],
  ['the binary is writable by others', { binary: { mode: 0o100757 } }],
])('the wrapper stays when %s', (_name, installation) => {
  assert.equal(decide(installation), undefined);
});

test('the wrapper stays when the framework version cannot be read', () => {
  const files = filesOf(NEWER_FRAMEWORK);
  const unreadable: SimctlWrapperFiles = {
    ...files,
    readText: (file) => {
      if (file !== CORE_SIMULATOR_INFO_PLIST) return files.readText(file);
      throw Object.assign(new Error(`EACCES: ${file}`), { code: 'EACCES' });
    },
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
