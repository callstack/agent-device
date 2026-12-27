import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { HOST_COMMAND_REASONS } from '@agent-device/host-kit/command';
import type { AgentDeviceDevice, AppOpenResult } from '@agent-device/contracts/client';
import { isDeviceLostError } from '@agent-device/contracts/lease-scope';
import type { CliFlags } from '@agent-device/contracts/command';
import {
  AppError,
  errorMessage,
  throwDaemonError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import {
  deviceFieldsFromPublicPlatform,
  matchesDeviceSelector,
  type DeviceSelector,
} from '@agent-device/kernel/device';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { ApprovedBuild, BuildFacts } from './build-run.ts';
import type { BuildCleanup } from './build-source.ts';

export const VERIFICATION = {
  // The builder must return a regular file directly inside its private output directory.
  output: { reason: 'build_output_unavailable' },
  // The caller canceled the build. After download, use artifactPath to retry install.
  canceled: { reason: 'build_canceled' },
  // Device selection failed. Check the connection or select a booted iOS simulator with install, open and snapshot.
  device: { reason: 'build_device_unavailable' },
  // The simulator lease ended. Disconnect, connect again and install the download at artifactPath.
  lease: { reason: 'build_lease_lost' },
  // Install failed or did not identify an iOS bundle in the selected session. Retry install with artifactPath.
  install: { reason: 'build_install_failed' },
  // Open did not capture the installed app without activating the target. The archive is at artifactPath.
  open: { reason: 'build_open_unconfirmed' },
  // The simulator supports prepare but the runner did not confirm the same app in the foreground. The archive is at artifactPath.
  foreground: { reason: 'build_foreground_unconfirmed' },
} as const satisfies ReasonTable<'build'>;

export async function keepDownload(file: string, outDir: string, build: BuildFacts) {
  try {
    if (path.dirname(file) !== outDir || !(await fs.lstat(file)).isFile())
      throw new Error('Expected a regular file in the build output directory.');
    const kept = path.join(path.dirname(outDir), path.basename(file));
    await fs.rename(file, kept);
    return kept;
  } catch (error) {
    throw new AppError(
      'COMMAND_FAILED',
      'Build finished. Could not retain the downloaded app.',
      { ...build, ...VERIFICATION.output, stage: 'built' },
      error,
    );
  }
}

function bootedSimulator(device: AgentDeviceDevice) {
  return (
    device.platform === 'ios' &&
    device.kind === 'simulator' &&
    device.target === 'mobile' &&
    (!device.appleOs || device.appleOs === 'ios' || device.appleOs === 'ipados') &&
    device.booted === true
  );
}

function missingSimulatorTools(error: unknown) {
  return (
    error instanceof AppError &&
    (error.code === 'UNSUPPORTED_PLATFORM' ||
      error.code === 'TOOL_MISSING' ||
      (error.code === 'COMMAND_FAILED' &&
        error.details?.reason === HOST_COMMAND_REASONS.xcrunToolNotFound.reason))
  );
}

function noSuitableDevice(error: unknown) {
  return (
    missingSimulatorTools(error) ||
    (error instanceof AppError &&
      (error.code === 'DEVICE_NOT_FOUND' || error.code === 'AMBIGUOUS_MATCH'))
  );
}

export function installCommand(archive: string, flags: CliFlags, udid?: string) {
  const args = ['agent-device', 'install', archive, '--platform', 'ios'];
  if (udid && !flags.leaseId) args.push('--udid', udid);
  if (flags.session) args.push('--session', flags.session);
  if (flags.iosSimulatorDeviceSet)
    args.push('--ios-simulator-device-set', flags.iosSimulatorDeviceSet);
  if (flags.stateDir) args.push('--state-dir', flags.stateDir);
  if (flags.remoteConfig) args.push('--remote-config', flags.remoteConfig);
  if (flags.daemonBaseUrl) args.push('--daemon-base-url', flags.daemonBaseUrl);
  return args.map(shellQuoteIfNeeded).join(' ');
}

function assertBookedDeviceMatches(selected: AgentDeviceDevice, selectors: DeviceSelector) {
  const simulator = { ...selected, ...deviceFieldsFromPublicPlatform(selected.platform) };
  for (const [key, value] of Object.entries(selectors)) {
    if (
      !value ||
      matchesDeviceSelector(simulator, { [key]: value }, { includeExplicitSelectors: true })
    )
      continue;
    const flag = key === 'deviceName' ? 'device' : key;
    throw new AppError(
      'DEVICE_NOT_FOUND',
      `--${flag} ${JSON.stringify(value)} does not match the selected simulator ${JSON.stringify(selected.name)} (${selected.id}).`,
      VERIFICATION.device,
    );
  }
}

async function selectBuildDevice(
  { client, flags, signal, cloudSelectors }: ApprovedBuild,
  named: boolean,
) {
  const { session, device, udid, serial, target, iosSimulatorDeviceSet } = flags;
  const selection = {
    session,
    platform: 'ios',
    device,
    udid,
    serial,
    target,
    iosSimulatorDeviceSet,
    iosXctestrunFile: flags.iosXctestrunFile,
    iosXctestDerivedDataPath: flags.iosXctestDerivedDataPath,
    iosXctestEnvDir: flags.iosXctestEnvDir,
    signal,
  } as const;
  const ready = await client.devices.capabilities(selection).catch((error: unknown) => {
    if (named || !noSuitableDevice(error)) throw error;
    return { error };
  });
  const booted = !('error' in ready) && bootedSimulator(ready.device);
  if (!booted && !named && !signal.aborted) {
    const devices = await client.devices.list(selection).catch((error: unknown) => {
      if (!missingSimulatorTools(error)) throw error;
      return undefined;
    });
    if (!devices)
      return { kind: 'save', reason: 'Local iOS simulator tools are unavailable.' } as const;
    if (!devices.some(bootedSimulator))
      return { kind: 'save', reason: 'No iPhone or iPad simulator is booted.' } as const;
  }
  if ('error' in ready) throw ready.error;
  const selected = ready.device;
  if (cloudSelectors) assertBookedDeviceMatches(selected, cloudSelectors);
  if (
    !booted ||
    (udid && selected.id !== udid) ||
    !['install', 'open', 'snapshot'].every((command) => ready.availableCommands.includes(command))
  ) {
    throw new AppError(
      booted ? 'COMMAND_FAILED' : 'DEVICE_NOT_FOUND',
      'Select a booted iOS simulator that supports install, open and snapshot.',
      VERIFICATION.device,
    );
  }
  return {
    kind: 'selected',
    scope: { ...selection, device: undefined, udid: selected.id },
    canPrepare: ready.availableCommands.includes('prepare'),
  } as const;
}

export async function prepareVerification(options: ApprovedBuild) {
  const { client, flags, signal, timings } = options;
  // Saved connections also supply their session in the effective flags.
  const named = [
    flags.session,
    flags.device,
    flags.udid,
    flags.serial,
    flags.target,
    flags.iosSimulatorDeviceSet,
    flags.leaseId,
    flags.remoteConfig,
    flags.daemonBaseUrl,
  ].filter(Boolean);
  const selected = await selectBuildDevice(options, named.length > 0).catch((error: unknown) => {
    const message = signal.aborted
      ? 'Build canceled during device selection.'
      : `Cannot select the build device. ${errorMessage(error)}`;
    const reason = signal.aborted ? VERIFICATION.canceled : VERIFICATION.device;
    const hint =
      flags.session && named.length === 1 && noSuitableDevice(error)
        ? 'To build without a device, clear the session: omit --session, unset AGENT_DEVICE_SESSION, and remove any session default from the agent-device config in use. If a saved connection supplies the session, disconnect that connection first.'
        : error instanceof AppError
          ? error.details?.hint
          : undefined;
    throw new AppError('COMMAND_FAILED', message, { ...reason, hint }, error);
  });
  if (selected.kind === 'save') return selected;
  const { scope, canPrepare } = selected;
  const { session, udid } = scope;
  const verify = async (artifactPath: string, cleanup: BuildCleanup, build: BuildFacts) => {
    let step: 'install' | 'open' | 'foreground' = 'install';
    let bundleId: string | undefined;
    try {
      signal.throwIfAborted();
      timings.stage('installing');
      const installed = await client.apps.install({ ...scope, appPath: artifactPath });
      bundleId = installed.bundleId;
      if (
        !bundleId ||
        installed.platform !== 'ios' ||
        (session && installed.identifiers.session !== session)
      )
        throw new Error('Install did not identify an iOS bundle in the selected session.');
      step = 'open';
      signal.throwIfAborted();
      timings.stage('opening');
      const opened = await client.apps.open({
        ...scope,
        app: bundleId,
        snapshot: true,
        postGestureStabilization: false,
      });
      checkOpen(opened, bundleId, udid, installed.identifiers.session);
      step = 'foreground';
      signal.throwIfAborted();
      const result = { bundleId, session: opened.session, udid };
      if (!canPrepare)
        return {
          ...result,
          stage: 'opened' as const,
          message: `Installed and opened ${bundleId} in ${opened.session}. This simulator cannot confirm that the app stays in the foreground.`,
        };
      timings.stage('verifying');
      await client.command.prepare({ ...scope, action: 'ios-runner' });
      signal.throwIfAborted();
      const state = await client.command.appState(scope);
      checkForeground(state, bundleId, udid);
      return { ...result, stage: 'confirmed' as const };
    } catch (error) {
      cleanup.keep = true;
      const stage = step === 'install' ? 'built' : 'installed';
      const { message, reason } = verificationFailure(step, signal.aborted, error);
      const lost = reason === VERIFICATION.lease;
      const install = installCommand(artifactPath, flags, lost ? undefined : udid);
      throw new AppError(
        'COMMAND_FAILED',
        lost
          ? `Build finished. Kept ${artifactPath}. ${message}`
          : `${message} ${errorMessage(error)} Kept ${artifactPath}`,
        {
          ...build,
          ...reason,
          stage,
          bundleId,
          artifactPath,
          hint: lost
            ? `Run agent-device disconnect in this session, then connect again. Then run: ${install}`
            : install,
        },
        error,
      );
    }
  };
  return { kind: 'install', verify } as const;
}

function verificationFailure(
  step: 'install' | 'open' | 'foreground',
  canceled: boolean,
  error: unknown,
) {
  if (canceled)
    return {
      reason: VERIFICATION.canceled,
      message: `Build verification canceled during ${step}.`,
    };
  if (isDeviceLostError(error))
    return {
      reason: VERIFICATION.lease,
      message: 'The device is no longer available.',
    };
  return {
    reason: VERIFICATION[step],
    message:
      step === 'install' ? 'Build finished. Install failed.' : 'App installed, not confirmed.',
  };
}

function checkOpen(opened: AppOpenResult, bundleId: string, udid: string, session?: string) {
  if (opened.initialSnapshotError) throwDaemonError(opened.initialSnapshotError);
  if (
    opened.session !== session ||
    opened.device?.id !== udid ||
    opened.appBundleId !== bundleId ||
    !Array.isArray(opened.snapshot?.nodes) ||
    opened.snapshot.targetActivation
  )
    throw new Error('No independent first snapshot of the installed app.');
}

function checkForeground(
  state: Awaited<ReturnType<AgentDeviceClient['command']['appState']>>,
  bundleId: string,
  udid: string,
) {
  if (
    state.platform !== 'ios' ||
    state.appBundleId !== bundleId ||
    state.source !== 'runner' ||
    state.state !== 'runningForeground' ||
    (state.device_udid && state.device_udid !== udid)
  )
    throw new Error('The runner did not confirm the installed app in the foreground.');
}
