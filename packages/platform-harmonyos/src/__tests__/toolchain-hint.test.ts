import assert from 'node:assert/strict';
import { test } from 'vitest';
import { HARMONY_TOOLCHAIN_ROOT_ENV_NAMES } from '../toolchain-roots.ts';
import { harmonyHdcMissingHint } from '../toolchain-hint.ts';

const HINT = harmonyHdcMissingHint('/state dir');

test('the hdc-missing hint names every root and the startup-environment rule', () => {
  for (const name of HARMONY_TOOLCHAIN_ROOT_ENV_NAMES) {
    assert.ok(HINT.includes(name), `${name} missing from: ${HINT}`);
  }
  // The rule a caller cannot infer: the daemon already running read its environment at startup.
  assert.match(HINT, /environment it started with/);
  assert.match(HINT, /exporting them afterwards does not\s+reach that daemon/);
});

test('the hdc-missing hint prints the stop pinned to the answering daemon and says where it runs', () => {
  // The state directory is quoted: a path with a space is still one argument to the shell.
  assert.ok(
    HINT.includes("agent-device daemon stop --state-dir '/state dir'"),
    `stop missing from: ${HINT}`,
  );
  assert.match(HINT, /on the host that runs it/);
});
