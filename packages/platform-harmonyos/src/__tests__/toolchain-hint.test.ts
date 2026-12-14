import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'vitest';
import {
  HARMONY_TOOLCHAIN_ROOT_ENV_NAMES,
  harmonyToolchainDirectories,
} from '../toolchain-roots.ts';
import { HARMONY_HDC_MISSING_HINT } from '../toolchain-hint.ts';

test('the hdc-missing hint names every root and the startup-environment rule', () => {
  for (const name of HARMONY_TOOLCHAIN_ROOT_ENV_NAMES) {
    assert.ok(
      HARMONY_HDC_MISSING_HINT.includes(name),
      `${name} missing from: ${HARMONY_HDC_MISSING_HINT}`,
    );
  }
  // The rule a caller cannot infer: the daemon already running read its environment at startup.
  assert.match(HARMONY_HDC_MISSING_HINT, /environment it started with/);
});

test('the hdc-missing hint tells the operator where to stop the daemon', () => {
  assert.match(HARMONY_HDC_MISSING_HINT, /On the daemon host/);
  assert.match(HARMONY_HDC_MISSING_HINT, /agent-device daemon stop/);
  assert.match(HARMONY_HDC_MISSING_HINT, /same `--state-dir` if you used one/);
});

test('whitespace-only roots do not produce toolchain directories', () => {
  assert.deepEqual(
    harmonyToolchainDirectories({
      HDC_SDK_PATH: ' ',
      DEVECO_SDK_HOME: ' ',
      HARMONYOS_COMMAND_LINE_TOOLS: ' ',
    }),
    [],
  );
});

test('toolchain roots trim surrounding whitespace and preserve internal spaces', () => {
  assert.deepEqual(
    harmonyToolchainDirectories({
      HDC_SDK_PATH: '  hdc sdk  ',
      DEVECO_SDK_HOME: '  dev eco  ',
      HARMONYOS_COMMAND_LINE_TOOLS: '  command line tools  ',
    }),
    [
      'hdc sdk',
      path.join('dev eco', 'default', 'openharmony', 'toolchains'),
      path.join('command line tools', 'sdk', 'default', 'openharmony', 'toolchains'),
    ],
  );
});
