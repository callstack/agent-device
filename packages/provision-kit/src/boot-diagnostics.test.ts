import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  bootFailureHint,
  classifyBootFailure,
  type BootFailureReason,
} from './boot-diagnostics.ts';
import { isInfrastructureBootFailureReason } from '@agent-device/contracts/boot-failure';
import { AppError } from '@agent-device/kernel/errors';

test('classifyBootFailure maps timeout errors', () => {
  const reason = classifyBootFailure({
    message: 'bootstatus timed out after 120s',
    context: { platform: 'ios', phase: 'boot' },
  });
  assert.equal(reason, 'IOS_BOOT_TIMEOUT');
});

test('classifyBootFailure maps tool missing from AppError code (ios)', () => {
  const reason = classifyBootFailure({
    error: new AppError('TOOL_MISSING', 'xcrun not found in PATH'),
    context: { platform: 'ios', phase: 'boot' },
  });
  assert.equal(reason, 'IOS_TOOL_MISSING');
});

test('classifyBootFailure reads stderr from AppError details', () => {
  const reason = classifyBootFailure({
    error: new AppError('COMMAND_FAILED', 'simctl failed', {
      stderr: 'bootstatus timed out',
    }),
    context: { platform: 'ios', phase: 'boot' },
  });
  assert.equal(reason, 'IOS_BOOT_TIMEOUT');
});

test('bootFailureHint returns actionable guidance', () => {
  const hint = bootFailureHint('IOS_RUNNER_CONNECT_TIMEOUT');
  assert.equal(hint.includes('xcodebuild logs'), true);
  assert.match(hint, /simulator responsiveness/);
});

test('bootFailureHint tailors runner connect guidance to the target device kind', () => {
  const physicalHint = bootFailureHint('IOS_RUNNER_CONNECT_TIMEOUT', { deviceKind: 'device' });
  assert.match(physicalHint, /physical device is unlocked, trusted, and reachable/);
  assert.doesNotMatch(physicalHint, /simulator/i);

  const macosHint = bootFailureHint('IOS_RUNNER_CONNECT_TIMEOUT', { deviceKind: 'macos' });
  assert.match(macosHint, /macOS UI automation permissions/);
  assert.doesNotMatch(macosHint, /simulator/i);

  const simulatorHint = bootFailureHint('IOS_RUNNER_CONNECT_TIMEOUT', { deviceKind: 'simulator' });
  assert.match(simulatorHint, /simulator responsiveness/);
});

const HINT_CASES = [
  ['IOS_BOOT_TIMEOUT', /simctl bootstatus/],
  ['ANDROID_BOOT_TIMEOUT', /sys\.boot_completed/],
  ['ADB_TRANSPORT_UNAVAILABLE', /adb devices -l/],
  ['CI_RESOURCE_STARVATION_SUSPECTED', /resource constrained/],
  ['IOS_TOOL_MISSING', /xcode-select --install/],
  ['BOOT_COMMAND_FAILED', /failing boot phase/],
  ['UNKNOWN', /Retry once/],
] satisfies ReadonlyArray<readonly [BootFailureReason, RegExp]>;

test.each(HINT_CASES)('bootFailureHint gives %s its own remediation text', (reason, expected) => {
  assert.match(bootFailureHint(reason), expected);
});

test('connect phase does not classify non-timeout errors as connect timeout', () => {
  const reason = classifyBootFailure({
    message: 'Runner returned malformed JSON payload',
    context: { platform: 'ios', phase: 'connect' },
  });
  assert.equal(reason, 'BOOT_COMMAND_FAILED');
});

test('classifies a runner install blocked by provisioning, not as a connect timeout', () => {
  // Real xcodebuild output from an iPhone that was not in the signing account.
  // The installer prose around it is localized by macOS, so only the CoreDevice
  // error code and the English framework strings can be matched.
  const stderr = [
    'AgentDeviceRunnerUITests-Runner encountered an error (Failed to install or launch the test runner.',
    '(Underlying Error: Nie można zainstalować „AgentDeviceRunnerUITests-Runner”.',
    'Failed to install embedded profile for com.callstack.agentdevice.runner.uitests.xctrunner :',
    '0xe8008012 (This provisioning profile cannot be installed on this device.)))',
    '** TEST EXECUTE FAILED **',
  ].join('\n');

  const reason = classifyBootFailure({
    message: 'Runner did not accept connection (xcodebuild exited early)',
    stderr,
    context: { platform: 'ios', phase: 'connect' },
  });

  assert.equal(reason, 'IOS_RUNNER_DEVICE_NOT_PROVISIONED');
  assert.match(bootFailureHint(reason), /provisioning profile does not cover it/);
  assert.match(bootFailureHint(reason), /Register the device/);
});

test('a provisioning failure is not treated as retryable infrastructure', () => {
  // Retrying cannot register a device with a signing team.
  assert.equal(isInfrastructureBootFailureReason('IOS_RUNNER_DEVICE_NOT_PROVISIONED'), false);
});

test('the infrastructure subset is exactly the boot reasons a host or transport change clears', () => {
  // Typed as BootFailureReason, so a spelling no boot table row declares does not compile.
  const infrastructure: readonly BootFailureReason[] = [
    'IOS_BOOT_TIMEOUT',
    'IOS_RUNNER_CONNECT_TIMEOUT',
    'IOS_RUNNER_OWNED_BY_OTHER_DAEMON',
    'IOS_TOOL_MISSING',
    'ANDROID_BOOT_TIMEOUT',
    'ADB_TRANSPORT_UNAVAILABLE',
    'CI_RESOURCE_STARVATION_SUSPECTED',
  ];
  const other: readonly BootFailureReason[] = [
    'IOS_RUNNER_DEVICE_NOT_PROVISIONED',
    'BOOT_COMMAND_FAILED',
    'UNKNOWN',
  ];
  for (const reason of infrastructure)
    assert.equal(isInfrastructureBootFailureReason(reason), true);
  for (const reason of other) assert.equal(isInfrastructureBootFailureReason(reason), false);
});

test('a live foreign runner owner is typed infrastructure', () => {
  assert.equal(isInfrastructureBootFailureReason('IOS_RUNNER_OWNED_BY_OTHER_DAEMON'), true);
  assert.match(bootFailureHint('IOS_RUNNER_OWNED_BY_OTHER_DAEMON'), /owning agent-device session/);
});

test.each([
  'Provisioning profile "Agent Device" has expired.',
  'Failed to install embedded profile: signing certificate is not valid.',
])('does not mistake an unrelated signing failure for an unregistered device: %s', (stderr) => {
  const reason = classifyBootFailure({
    message: 'Runner did not accept connection (xcodebuild exited early)',
    stderr,
    context: { platform: 'ios', phase: 'connect' },
  });

  assert.equal(reason, 'BOOT_COMMAND_FAILED');
});

test('still classifies a genuine runner connect timeout as such', () => {
  assert.equal(
    classifyBootFailure({
      message: 'Runner did not accept connection',
      context: { platform: 'ios', phase: 'connect' },
    }),
    'IOS_RUNNER_CONNECT_TIMEOUT',
  );
});
