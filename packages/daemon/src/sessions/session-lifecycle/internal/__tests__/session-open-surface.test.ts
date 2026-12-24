import { expect, test } from 'vitest';
import { buildOpenResult } from '../session-open-surface.ts';
import { IOS_SIMULATOR, TVOS_SIMULATOR } from '@agent-device/test-kit';
import assert from 'node:assert/strict';

test('buildOpenResult exposes the Vega serial without leaking an internal platform alias', () => {
  const result = buildOpenResult({
    sessionName: 'vega-tv',
    sessionStateDir: '/tmp/state',
    runnerLogPath: '/tmp/runner.log',
    requestLogPath: '/tmp/request.ndjson',
    eventLogPath: '/tmp/events.ndjson',
    appName: 'com.example.app.main',
    surface: 'app',
    device: {
      platform: 'vega',
      id: 'amazon-vvd',
      name: 'Vega Virtual Device',
      kind: 'emulator',
      target: 'tv',
      booted: true,
    },
    runtimeHintCount: () => 0,
    sessionReused: false,
    hidePreviousClaimOwner: false,
  });

  assert.equal(result.platform, 'vega');
  assert.equal(result.serial, 'amazon-vvd');
  assert.equal(result.target, 'tv');
});

const IOS_OPEN_RESULT_BASE = {
  sessionName: 'ios-launch-url',
  sessionStateDir: '/tmp/state',
  runnerLogPath: '/tmp/runner.log',
  requestLogPath: '/tmp/request.ndjson',
  eventLogPath: '/tmp/events.ndjson',
  surface: 'app' as const,
  device: IOS_SIMULATOR,
  runtimeHintCount: () => 0,
  sessionReused: false,
};

// #4525: `open --json` is the one source a remote CI integration reads the capture OS from.
test('buildOpenResult reports the OS version and model the host reported, and omits what it did not', () => {
  const described = buildOpenResult({
    ...IOS_OPEN_RESULT_BASE,
    hidePreviousClaimOwner: false,
    device: { ...IOS_SIMULATOR, model: 'iPhone 17 Pro', osVersion: '27.0' },
  });
  assert.equal(described.kind, 'simulator');
  assert.equal(described.model, 'iPhone 17 Pro');
  assert.equal(described.osVersion, '27.0');

  // A host or provider that reports nothing gets no field: the reader cannot tell a
  // guessed OS from a read one, so silence is the only honest answer.
  const unreported = buildOpenResult({ ...IOS_OPEN_RESULT_BASE, hidePreviousClaimOwner: false });
  assert.equal(unreported.kind, 'simulator');
  assert.equal('model' in unreported, false);
  assert.equal('osVersion' in unreported, false);
});

test('buildOpenResult exposes typed device-selection evidence once at response level', () => {
  const result = buildOpenResult({
    sessionName: 'ios-selection',
    sessionStateDir: '/tmp/state',
    runnerLogPath: '/tmp/runner.log',
    requestLogPath: '/tmp/request.ndjson',
    eventLogPath: '/tmp/events.ndjson',
    surface: 'app',
    device: IOS_SIMULATOR,
    runtimeHintCount: () => 0,
    sessionReused: false,
    hidePreviousClaimOwner: false,
    selection: {
      device: IOS_SIMULATOR,
      reason: 'single-booted-local',
      source: 'local',
      candidateCount: 1,
      bootOccurred: false,
    },
  });

  assert.deepEqual(result.selection, {
    reason: 'single-booted-local',
    source: 'local',
    candidateCount: 1,
    bootOccurred: false,
  });
});

test('buildOpenResult reports an answered launch confirmation and omits one that never appeared', () => {
  const base = { ...IOS_OPEN_RESULT_BASE, hidePreviousClaimOwner: false };

  assert.equal(
    buildOpenResult({ ...base, outcome: { timing: {}, launchConfirmation: 'accepted' } })
      .launchConfirmation,
    'accepted',
  );
  const unanswered = buildOpenResult({
    ...base,
    outcome: {
      timing: {},
      launchConfirmation: 'unanswered',
      launchConfirmationReason: 'alert-unrecognized',
    },
  });
  expect(unanswered.warnings).toEqual([expect.stringContaining('iOS shows an alert')]);
  assert.equal(unanswered.launchConfirmation, 'unanswered');
  assert.equal(unanswered.launchConfirmationReason, 'alert-unrecognized');
  assert.equal('launchConfirmation' in buildOpenResult(base), false);
  assert.equal('launchConfirmationReason' in buildOpenResult(base), false);
});

test('tvOS launch warnings name the device OS and stay absent without a prompt', () => {
  const base = { ...IOS_OPEN_RESULT_BASE, device: TVOS_SIMULATOR, hidePreviousClaimOwner: false };
  for (const reason of ['alert-unrecognized', 'url-owner-unresolved'] as const) {
    const result = buildOpenResult({
      ...base,
      outcome: { timing: {}, launchConfirmation: 'unanswered', launchConfirmationReason: reason },
    });
    expect(result).toMatchObject({
      launchConfirmation: 'unanswered',
      launchConfirmationReason: reason,
      warnings: [expect.stringContaining('tvOS')],
    });
  }
  const failed = buildOpenResult({
    ...base,
    outcome: { timing: {}, launchConfirmationProbeFailure: 'alert-read' },
  });
  expect(failed.warnings).toEqual([expect.stringContaining('whether tvOS is asking')]);
  const clear = buildOpenResult({ ...base, outcome: { timing: {} } });
  expect(clear).not.toHaveProperty('warnings');
  expect(clear).not.toHaveProperty('launchConfirmation');
});

test('buildOpenResult orders the claim, runtime hint cleanup, and launch confirmation warnings', () => {
  const replacedRuntimeHintsWarning = 'The earlier runtime hints could not be removed.';
  const result = buildOpenResult({
    ...IOS_OPEN_RESULT_BASE,
    hidePreviousClaimOwner: false,
    tookOverDeviceClaim: {
      session: 'previous',
      workspace: '/tmp/previous',
      stateDir: '/tmp/previous-state',
      ownerToken: 'previous-owner',
      bootedAtMs: 1,
    },
    replacedRuntimeHintsWarning,
    outcome: {
      timing: {},
      launchConfirmation: 'unanswered',
      launchConfirmationReason: 'url-owner-unresolved',
    },
  });

  expect(result.warnings).toEqual([
    expect.stringContaining('Took the device from session "previous" in workspace "/tmp/previous"'),
    replacedRuntimeHintsWarning,
    expect.stringContaining(
      "the installed app that owns the launch URL's scheme could not be resolved",
    ),
  ]);
});

const LEASE_TAKEOVER_RESULT = {
  ...IOS_OPEN_RESULT_BASE,
  tookOverDeviceClaim: {
    session: 'previous-owner-session',
    workspace: '/tmp/previous-owner-workspace',
    stateDir: '/tmp/previous-owner-state',
    ownerToken: 'previous-owner',
    bootedAtMs: 1,
  },
};

test('buildOpenResult hides the previous claim owner from a lease tenant', () => {
  const result = buildOpenResult({ ...LEASE_TAKEOVER_RESULT, hidePreviousClaimOwner: true });

  expect(result.warnings).toHaveLength(1);
  expect(JSON.stringify(result.warnings)).not.toContain(
    LEASE_TAKEOVER_RESULT.tookOverDeviceClaim.session,
  );
  expect(JSON.stringify(result.warnings)).not.toContain(
    LEASE_TAKEOVER_RESULT.tookOverDeviceClaim.workspace,
  );
});

test('buildOpenResult hides the previous claim owner when the disclosure decision is missing', () => {
  // @ts-expect-error Callers must provide the disclosure decision.
  const result = buildOpenResult(LEASE_TAKEOVER_RESULT);

  expect(result.warnings).toHaveLength(1);
  expect(JSON.stringify(result.warnings)).not.toContain(
    LEASE_TAKEOVER_RESULT.tookOverDeviceClaim.session,
  );
  expect(JSON.stringify(result.warnings)).not.toContain(
    LEASE_TAKEOVER_RESULT.tookOverDeviceClaim.workspace,
  );
});

test('buildOpenResult names the other launcher activities and how to open one', () => {
  const others = ['com.example.app/.Second'];
  const base = { ...IOS_OPEN_RESULT_BASE, hidePreviousClaimOwner: false };
  const result = buildOpenResult({
    ...base,
    outcome: { timing: {}, otherLauncherActivities: others },
  });

  expect(result.otherLauncherActivities).toEqual(others);
  expect(result.warnings).toEqual([
    'The app has more than one launcher activity. Others: com.example.app/.Second. Open one with --activity <component>.',
  ]);
  expect(buildOpenResult(base)).not.toHaveProperty('otherLauncherActivities');
});
