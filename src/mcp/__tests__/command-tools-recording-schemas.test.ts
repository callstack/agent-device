import assert from 'node:assert/strict';
import { test } from 'vitest';
import { COMMAND_OUTPUT_SCHEMAS } from '@agent-device/command-surface';
import { validateAgainstSchema } from './output-schema-validator.ts';

// `record stop` answers two independent questions (ADR 0024): whether a playable export exists, and
// whether its recorder stopped. Only the second one's words are additive properties here — the
// stopped branch's required list is what it was before either fact was reported.
const STOPPED_RECORDING: Readonly<Record<string, unknown>> = {
  recording: 'stopped',
  outPath: '/daemon/capture.mp4',
  artifacts: [],
  durationMs: 4_000,
  showTouches: false,
};

test('MCP record stop schema advertises the recorder word and the disposition beside it', () => {
  assert.deepEqual(
    validateAgainstSchema(
      { ...STOPPED_RECORDING, recorder: 'unconfirmed', nativePathDisposition: 'pending' },
      COMMAND_OUTPUT_SCHEMAS.record,
    ),
    [],
  );
  assert.notDeepEqual(
    validateAgainstSchema(
      { ...STOPPED_RECORDING, recorder: 'probably-gone' },
      COMMAND_OUTPUT_SCHEMAS.record,
    ),
    [],
  );
  assert.notDeepEqual(
    validateAgainstSchema(
      { ...STOPPED_RECORDING, nativePathDisposition: 'deleted' },
      COMMAND_OUTPUT_SCHEMAS.record,
    ),
    [],
  );
});

test('MCP record stop schema keeps both facts optional on an unchanged required list', () => {
  assert.deepEqual(validateAgainstSchema(STOPPED_RECORDING, COMMAND_OUTPUT_SCHEMAS.record), []);

  const stoppedBranch = COMMAND_OUTPUT_SCHEMAS.record.oneOf?.find(
    (branch) => branch.properties?.recording?.const === 'stopped',
  );
  assert.ok(stoppedBranch, 'record schema must advertise the stopped branch');
  assert.deepEqual(stoppedBranch.required, [
    'recording',
    'outPath',
    'artifacts',
    'durationMs',
    'showTouches',
  ]);
});

// A recording an Android reboot ended has no export, so its stop is a branch of its own rather than
// the export branch with its required fields relaxed.
const BOOT_ENDED_RECORDING: Readonly<Record<string, unknown>> = {
  recording: 'stopped',
  reason: 'boot-ended',
  recorder: 'confirmed',
  artifactStatus: 'unavailable',
  artifacts: [],
  warning: 'The Android device rebooted and ended the recording.',
};

test('MCP record stop schema advertises the reboot-ended stop as its own branch', () => {
  assert.deepEqual(validateAgainstSchema(BOOT_ENDED_RECORDING, COMMAND_OUTPUT_SCHEMAS.record), []);
  for (const field of ['artifactStatus', 'warning']) {
    const { [field]: _dropped, ...incomplete } = BOOT_ENDED_RECORDING;
    assert.notDeepEqual(validateAgainstSchema(incomplete, COMMAND_OUTPUT_SCHEMAS.record), []);
  }
  // The validator does not read `maxItems`, so the advertised bound is pinned on the branch itself.
  const endedBranch = COMMAND_OUTPUT_SCHEMAS.record.oneOf?.find(
    (branch) => branch.properties?.reason?.const === 'boot-ended',
  );
  assert.equal(endedBranch?.properties?.artifacts?.maxItems, 0);
});
