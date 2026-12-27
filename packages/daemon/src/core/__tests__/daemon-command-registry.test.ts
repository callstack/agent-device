import assert from 'node:assert/strict';
import { test } from 'vitest';
import { INTERNAL_COMMANDS, PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import {
  canOverrideLockPolicySelector,
  canRunReplayScopedAction,
  DAEMON_COMMAND_DESCRIPTORS,
  getDaemonCommandRoute,
  getSessionCommandKind,
  ignoresSessionLease,
  isHumanControlMutation,
  isReadOnlyRequest,
  isLeaseAdmissionExempt,
  resolveSessionlessLeaseAdmissionExemption,
  shouldBlockForInvalidRecording,
  shouldGuardAndroidBlockingDialog,
  shouldLockSessionExecution,
  shouldPreferExplicitDeviceOverExistingSession,
  shouldValidateSessionSelector,
  resolveProviderDeviceResolutionIntent,
  resolveDaemonRequestResultDeadlineMs,
  resolveDaemonRequestTimeoutMs,
  usesSessionlessDefaultProviderDevice,
} from '../daemon-command-registry.ts';
import type { DaemonRequest } from '../daemon-request.ts';

test('only the commands that never touch their session ignore its lease', () => {
  assert.deepEqual(
    DAEMON_COMMAND_DESCRIPTORS.map(({ command }) => command)
      .filter(ignoresSessionLease)
      .sort(),
    [
      PUBLIC_COMMANDS.devices,
      INTERNAL_COMMANDS.leaseAllocate,
      INTERNAL_COMMANDS.leaseHeartbeat,
      INTERNAL_COMMANDS.leaseRelease,
      INTERNAL_COMMANDS.releaseMaterializedPaths,
      INTERNAL_COMMANDS.sessionList,
    ].sort(),
  );
});

test('daemon command registry owns specialized handler routes', () => {
  assert.equal(getDaemonCommandRoute(INTERNAL_COMMANDS.humanControl), 'humanControl');
  for (const command of [
    INTERNAL_COMMANDS.leaseAllocate,
    INTERNAL_COMMANDS.leaseHeartbeat,
    INTERNAL_COMMANDS.leaseRelease,
  ]) {
    assert.equal(getDaemonCommandRoute(command), 'lease', `${command} lease route`);
  }
  for (const command of [
    PUBLIC_COMMANDS.alert,
    PUBLIC_COMMANDS.diff,
    PUBLIC_COMMANDS.settings,
    PUBLIC_COMMANDS.snapshot,
    PUBLIC_COMMANDS.wait,
  ]) {
    assert.equal(getDaemonCommandRoute(command), 'snapshot', `${command} snapshot route`);
  }
  assert.equal(getDaemonCommandRoute(PUBLIC_COMMANDS.back), 'generic');
});

test('daemon command registry owns session handler subroutes', () => {
  assert.equal(getSessionCommandKind(INTERNAL_COMMANDS.sessionList), 'inventory');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.devices), 'inventory');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.capabilities), 'inventory');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.doctor), 'inventory');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.apps), 'inventory');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.boot), 'state');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.shutdown), 'state');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.appState), 'state');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.audio), 'observability');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.logs), 'observability');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.test), 'replay');
  assert.equal(getSessionCommandKind(PUBLIC_COMMANDS.open), undefined);
});

test('daemon command registry preserves request admission traits', () => {
  for (const command of [
    INTERNAL_COMMANDS.sessionList,
    PUBLIC_COMMANDS.capabilities,
    PUBLIC_COMMANDS.devices,
    PUBLIC_COMMANDS.doctor,
    INTERNAL_COMMANDS.releaseMaterializedPaths,
    INTERNAL_COMMANDS.leaseAllocate,
    INTERNAL_COMMANDS.leaseHeartbeat,
    INTERNAL_COMMANDS.leaseRelease,
  ]) {
    assert.equal(isLeaseAdmissionExempt(command), true, `${command} lease admission`);
    assert.equal(shouldLockSessionExecution(command), false, `${command} lock`);
  }

  for (const command of [
    INTERNAL_COMMANDS.sessionList,
    PUBLIC_COMMANDS.capabilities,
    PUBLIC_COMMANDS.devices,
    PUBLIC_COMMANDS.doctor,
    INTERNAL_COMMANDS.releaseMaterializedPaths,
  ]) {
    assert.equal(shouldValidateSessionSelector(command), false, `${command} selector`);
  }

  assert.equal(shouldValidateSessionSelector(INTERNAL_COMMANDS.leaseAllocate), true);
  assert.equal(isLeaseAdmissionExempt(PUBLIC_COMMANDS.open), false);
  assert.equal(shouldLockSessionExecution(PUBLIC_COMMANDS.open), true);
  assert.deepEqual(
    resolveSessionlessLeaseAdmissionExemption({
      ...makeRequest(PUBLIC_COMMANDS.apps),
      flags: { platform: 'android', leaseProvider: 'limrun' },
    }),
    { kind: 'provider-app-catalog', provider: 'limrun' },
  );
  assert.equal(
    resolveSessionlessLeaseAdmissionExemption({
      ...makeRequest(PUBLIC_COMMANDS.apps),
      flags: { platform: 'android', leaseProvider: 'limrun', leaseId: 'lease-a' },
    }),
    undefined,
  );
});

test('daemon command registry preserves replay and recording traits', () => {
  for (const command of [
    PUBLIC_COMMANDS.alert,
    PUBLIC_COMMANDS.appSwitcher,
    PUBLIC_COMMANDS.back,
    PUBLIC_COMMANDS.click,
    PUBLIC_COMMANDS.clipboard,
    PUBLIC_COMMANDS.close,
    PUBLIC_COMMANDS.diff,
    PUBLIC_COMMANDS.fill,
    PUBLIC_COMMANDS.find,
    PUBLIC_COMMANDS.focus,
    PUBLIC_COMMANDS.gesture,
    PUBLIC_COMMANDS.get,
    PUBLIC_COMMANDS.home,
    PUBLIC_COMMANDS.install,
    PUBLIC_COMMANDS.is,
    PUBLIC_COMMANDS.keyboard,
    PUBLIC_COMMANDS.longPress,
    PUBLIC_COMMANDS.open,
    PUBLIC_COMMANDS.orientation,
    PUBLIC_COMMANDS.perf,
    PUBLIC_COMMANDS.press,
    PUBLIC_COMMANDS.push,
    PUBLIC_COMMANDS.reactNative,
    PUBLIC_COMMANDS.record,
    PUBLIC_COMMANDS.reinstall,
    PUBLIC_COMMANDS.screenshot,
    PUBLIC_COMMANDS.scroll,
    PUBLIC_COMMANDS.settings,
    PUBLIC_COMMANDS.snapshot,
    PUBLIC_COMMANDS.swipe,
    PUBLIC_COMMANDS.trace,
    PUBLIC_COMMANDS.triggerAppEvent,
    PUBLIC_COMMANDS.tvRemote,
    PUBLIC_COMMANDS.type,
    PUBLIC_COMMANDS.uninstall,
    PUBLIC_COMMANDS.viewport,
    PUBLIC_COMMANDS.voiceover,
    PUBLIC_COMMANDS.wait,
  ]) {
    assert.equal(canRunReplayScopedAction(command), true, `${command} replay scope`);
  }

  assert.equal(canRunReplayScopedAction(PUBLIC_COMMANDS.apps), false);
  assert.equal(shouldBlockForInvalidRecording(PUBLIC_COMMANDS.record), false);
  assert.equal(shouldBlockForInvalidRecording(PUBLIC_COMMANDS.close), false);
  assert.equal(shouldBlockForInvalidRecording(PUBLIC_COMMANDS.snapshot), true);
});

test('daemon command registry preserves Android modal and lock-policy traits', () => {
  for (const command of [
    PUBLIC_COMMANDS.back,
    PUBLIC_COMMANDS.click,
    PUBLIC_COMMANDS.fill,
    PUBLIC_COMMANDS.focus,
    PUBLIC_COMMANDS.gesture,
    PUBLIC_COMMANDS.home,
    PUBLIC_COMMANDS.keyboard,
    PUBLIC_COMMANDS.longPress,
    PUBLIC_COMMANDS.press,
    PUBLIC_COMMANDS.orientation,
    PUBLIC_COMMANDS.scroll,
    PUBLIC_COMMANDS.swipe,
    PUBLIC_COMMANDS.type,
  ]) {
    assert.equal(shouldGuardAndroidBlockingDialog(command), true, `${command} Android guard`);
  }

  assert.equal(shouldGuardAndroidBlockingDialog(PUBLIC_COMMANDS.get), false);
  assert.equal(shouldGuardAndroidBlockingDialog(PUBLIC_COMMANDS.telephony), false);
  assert.equal(canOverrideLockPolicySelector(PUBLIC_COMMANDS.apps), true);
  assert.equal(canOverrideLockPolicySelector(PUBLIC_COMMANDS.capabilities), true);
  assert.equal(canOverrideLockPolicySelector(PUBLIC_COMMANDS.devices), true);
  assert.equal(canOverrideLockPolicySelector(PUBLIC_COMMANDS.doctor), true);
  assert.equal(canOverrideLockPolicySelector(PUBLIC_COMMANDS.open), false);
});

test('daemon command registry preserves provider device resolution traits', () => {
  assert.equal(
    shouldPreferExplicitDeviceOverExistingSession(makeRequest(PUBLIC_COMMANDS.apps)),
    true,
  );
  assert.equal(
    shouldPreferExplicitDeviceOverExistingSession(makeRequest(PUBLIC_COMMANDS.capabilities)),
    true,
  );
  assert.equal(
    shouldPreferExplicitDeviceOverExistingSession(makeRequest(PUBLIC_COMMANDS.snapshot)),
    false,
  );
  assert.equal(usesSessionlessDefaultProviderDevice(makeRequest(PUBLIC_COMMANDS.open)), true);
  assert.equal(usesSessionlessDefaultProviderDevice(makeRequest(PUBLIC_COMMANDS.doctor)), true);
  assert.equal(
    usesSessionlessDefaultProviderDevice(makeRequest(PUBLIC_COMMANDS.record, ['start'])),
    true,
  );
  assert.equal(
    usesSessionlessDefaultProviderDevice(makeRequest(PUBLIC_COMMANDS.record, ['stop'])),
    false,
  );
  assert.equal(
    resolveProviderDeviceResolutionIntent(makeRequest(PUBLIC_COMMANDS.test), {
      hasExistingSession: false,
      hasExplicitDeviceIdentity: false,
      hasDeviceSelectionInput: false,
    }),
    'skip',
  );
  assert.equal(
    resolveProviderDeviceResolutionIntent(
      {
        ...makeRequest(PUBLIC_COMMANDS.test),
        flags: { shardAll: 2 },
      },
      {
        hasExistingSession: false,
        hasExplicitDeviceIdentity: false,
        hasDeviceSelectionInput: true,
      },
    ),
    'skip',
  );
  assert.equal(
    resolveProviderDeviceResolutionIntent(makeRequest(PUBLIC_COMMANDS.open), {
      hasExistingSession: false,
      hasExplicitDeviceIdentity: false,
      hasDeviceSelectionInput: false,
    }),
    'sessionless-default-device',
  );
  assert.equal(
    resolveProviderDeviceResolutionIntent(makeRequest(PUBLIC_COMMANDS.apps), {
      hasExistingSession: true,
      hasExplicitDeviceIdentity: true,
      hasDeviceSelectionInput: true,
    }),
    'explicit-device',
  );
  assert.equal(
    resolveProviderDeviceResolutionIntent(makeRequest(PUBLIC_COMMANDS.capabilities), {
      hasExistingSession: true,
      hasExplicitDeviceIdentity: false,
      hasDeviceSelectionInput: true,
    }),
    'existing-session',
  );
});

test('every lease-route command skips sessionless provider-device resolution', () => {
  // Enumerated from the registry route, not a hand list: lease-route requests
  // manage lease lifecycle/artifacts, never a device session, so sessionless
  // provider scoping must not trigger local device discovery for them.
  const leaseRouteCommands = [
    ...Object.values(PUBLIC_COMMANDS),
    ...Object.values(INTERNAL_COMMANDS),
  ].filter((command) => getDaemonCommandRoute(command) === 'lease');
  assert.ok(leaseRouteCommands.length >= 4, 'expected the lease route to enumerate its commands');
  for (const command of leaseRouteCommands) {
    assert.equal(
      resolveProviderDeviceResolutionIntent(makeRequest(command), {
        hasExistingSession: false,
        hasExplicitDeviceIdentity: false,
        hasDeviceSelectionInput: true,
      }),
      'skip',
      `${command} must not resolve a provider device sessionless`,
    );
  }
});

test('takeover passes lease admission and uses the normal execution lock', () => {
  assert.equal(isLeaseAdmissionExempt(INTERNAL_COMMANDS.humanControl), false);
  assert.equal(shouldLockSessionExecution(INTERNAL_COMMANDS.humanControl), true);
});

test('human-control admission derives existing semantics and treats unclassified requests as mutations', () => {
  for (const command of [
    'snapshot',
    'screenshot',
    'get',
    'is',
    'logs',
    'network',
    'events',
    'audio',
    'trace',
    'devices',
    'apps',
    'appstate',
    'doctor',
    'human_control',
    'lease_heartbeat',
  ]) {
    assert.equal(isHumanControlMutation(makeRequest(command)), false, command);
  }
  for (const [command, positionals] of [
    ['clipboard', ['read']],
    ['keyboard', ['status']],
    ['voiceover', []],
    ['alert', ['get']],
    ['find', ['text', 'Save', 'get', 'text']],
  ] as const) {
    assert.equal(isHumanControlMutation(makeRequest(command, [...positionals])), false, command);
  }
  for (const [command, positionals] of [
    ['clipboard', ['write', 'value']],
    ['clipboard', []],
    ['keyboard', ['dismiss']],
    ['alert', ['accept']],
    ['find', ['text', 'Save', 'click']],
    ['click', []],
    ['viewport', []],
    ['lease_release', []],
    ['future-command', []],
  ] as const) {
    assert.equal(isHumanControlMutation(makeRequest(command, [...positionals])), true, command);
  }
});

function makeRequest(command: string, positionals: string[] = []): DaemonRequest {
  return {
    command,
    token: 'test-token',
    session: 'registry-test',
    positionals,
    flags: {},
  };
}

// #4441 (decision 6856998913): the router's daemon request timeout for both source-install
// commands is the one 570 s source work budget; the admitting transport registers the same
// result deadline (admittedAt + 570 s), and unrelated commands keep no daemon deadline.
test('source-install requests resolve the 570 s daemon deadline and result deadline', () => {
  const request = (command: string) =>
    ({
      token: 't',
      session: 'default',
      command,
      positionals: [],
      flags: {},
    }) as DaemonRequest;
  for (const command of [PUBLIC_COMMANDS.installFromSource, INTERNAL_COMMANDS.installSource]) {
    assert.equal(resolveDaemonRequestTimeoutMs(request(command)), 570_000, command);
    const admittedAt = 1_000_000;
    assert.equal(
      resolveDaemonRequestResultDeadlineMs(request(command), admittedAt),
      admittedAt + 570_000,
      command,
    );
  }
  for (const command of [PUBLIC_COMMANDS.install, PUBLIC_COMMANDS.snapshot]) {
    assert.equal(resolveDaemonRequestTimeoutMs(request(command)), undefined, command);
  }
});

test('batch and replay transport deadlines match their resolved execution budgets', () => {
  const admittedAt = 1_000_000;
  for (const command of [PUBLIC_COMMANDS.batch, PUBLIC_COMMANDS.replay]) {
    const request = makeRequest(command);
    const executionBudgetMs = resolveDaemonRequestTimeoutMs(request);
    assert.notEqual(executionBudgetMs, undefined, command);
    assert.equal(
      resolveDaemonRequestResultDeadlineMs(request, admittedAt),
      admittedAt + executionBudgetMs!,
    );
  }
});

// The fact the transports stamp on each admitted request: only a request with no action in any of
// its steps may let a resend loop spend its deadline.
test('isReadOnlyRequest marks reads, and never a request that dispatches an action', () => {
  const request = (command: string, positionals: string[] = []) => ({
    token: 't',
    session: 'default',
    command,
    positionals,
    flags: {},
  });
  for (const [command, positionals] of [
    [PUBLIC_COMMANDS.snapshot, []],
    [PUBLIC_COMMANDS.screenshot, []],
    [PUBLIC_COMMANDS.alert, ['get']],
    [PUBLIC_COMMANDS.appState, []],
  ] as const) {
    assert.equal(isReadOnlyRequest(request(command, [...positionals])), true, command);
  }
  for (const [command, positionals] of [
    [PUBLIC_COMMANDS.press, ['@e1']],
    [PUBLIC_COMMANDS.swipe, ['up']],
    [PUBLIC_COMMANDS.alert, ['accept']],
    [PUBLIC_COMMANDS.batch, []],
    // Observability commands that change state: never read-only, though not human-control mutations.
    [PUBLIC_COMMANDS.logs, ['clear', '--restart']],
    [PUBLIC_COMMANDS.logs, ['start']],
    [PUBLIC_COMMANDS.logs, ['stop']],
    [PUBLIC_COMMANDS.logs, ['mark']],
    [PUBLIC_COMMANDS.audio, ['probe', 'start']],
    [PUBLIC_COMMANDS.audio, ['probe', 'stop']],
  ] as const) {
    const req = request(command, [...positionals]);
    assert.equal(isReadOnlyRequest(req), false, `${command} ${positionals.join(' ')}`);
  }
  assert.equal(isHumanControlMutation(request(PUBLIC_COMMANDS.logs, ['start']) as never), false);
});
