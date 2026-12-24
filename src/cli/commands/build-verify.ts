import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import type { AppOpenResult } from '@agent-device/contracts/client';
import {
  isInactiveLeaseError,
  isLeaseConnectionClosedError,
  isProviderInstanceEndedError,
} from '@agent-device/contracts/lease-scope';
import type { CliFlags } from '@agent-device/contracts/command';
import {
  AppError,
  CLOUD_ATTACHMENT_REASONS,
  errorMessage,
  throwDaemonError,
  type ReasonTable,
} from '@agent-device/kernel/errors';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import type { BuildCleanup } from './build-source.ts';

export const VERIFICATION = {
  // The builder must return a regular file directly inside its private output directory.
  output: { reason: 'build_output_unavailable' },
  // The caller canceled the build. After download, use artifactPath to retry install.
  canceled: { reason: 'build_canceled' },
  // Select a booted iOS simulator that supports install, open and snapshot before starting a build.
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

async function keepDownload(file: string, outDir: string, build: Record<string, unknown>) {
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

export async function prepareVerification(
  client: AgentDeviceClient,
  flags: CliFlags,
  signal: AbortSignal,
) {
  const { session, device, udid, target, iosSimulatorDeviceSet } = flags;
  const selection = {
    session,
    platform: 'ios',
    device,
    udid,
    target,
    iosSimulatorDeviceSet,
    iosXctestrunFile: flags.iosXctestrunFile,
    iosXctestDerivedDataPath: flags.iosXctestDerivedDataPath,
    iosXctestEnvDir: flags.iosXctestEnvDir,
    signal,
  } as const;
  const ready = await client.devices.capabilities(selection).catch((error: unknown) => {
    const message = signal.aborted
      ? 'Build canceled during device selection.'
      : `Cannot select the build device. ${errorMessage(error)}`;
    const reason = signal.aborted ? VERIFICATION.canceled : VERIFICATION.device;
    throw new AppError('COMMAND_FAILED', message, reason, error);
  });
  const selected = ready.device;
  if (
    selected.platform !== 'ios' ||
    selected.kind !== 'simulator' ||
    (selected.appleOs && !['ios', 'ipados'].includes(selected.appleOs)) ||
    (udid && selected.id !== udid) ||
    selected.target !== 'mobile' ||
    !selected.booted ||
    !ready.availableCommands.includes('install') ||
    !ready.availableCommands.includes('open') ||
    !ready.availableCommands.includes('snapshot')
  )
    throw new AppError(
      'COMMAND_FAILED',
      'Select a booted iOS simulator that supports install, open and snapshot.',
      VERIFICATION.device,
    );
  const scope = { ...selection, device: undefined, udid: selected.id };
  function retry(archive: string) {
    const args = ['agent-device', 'install', archive, '--platform', 'ios'];
    if (!flags.leaseId) args.push('--udid', selected.id);
    if (session) args.push('--session', session);
    if (iosSimulatorDeviceSet) args.push('--ios-simulator-device-set', iosSimulatorDeviceSet);
    if (flags.stateDir) args.push('--state-dir', flags.stateDir);
    if (flags.remoteConfig) args.push('--remote-config', flags.remoteConfig);
    if (flags.daemonBaseUrl) args.push('--daemon-base-url', flags.daemonBaseUrl);
    return args.map(shellQuoteIfNeeded).join(' ');
  }
  return async (file: string, cleanup: BuildCleanup, build: Record<string, unknown>) => {
    const artifactPath = await keepDownload(file, cleanup.outDir, build);
    let step: 'install' | 'open' | 'foreground' = 'install';
    let bundleId: string | undefined;
    try {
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
      const opened = await client.apps.open({
        ...scope,
        app: bundleId,
        snapshot: true,
        postGestureStabilization: false,
      });
      checkOpen(opened, bundleId, selected.id, installed.identifiers.session);
      step = 'foreground';
      signal.throwIfAborted();
      const result = { bundleId, session: opened.session, udid: selected.id };
      if (!ready.availableCommands.includes('prepare'))
        return {
          ...result,
          stage: 'opened' as const,
          message: `Installed and opened ${bundleId} in ${opened.session}. This simulator cannot confirm that the app stays in the foreground.`,
        };
      await client.command.prepare({ ...scope, action: 'ios-runner' });
      signal.throwIfAborted();
      const state = await client.command.appState(scope);
      checkForeground(state, bundleId, selected.id);
      return { ...result, stage: 'confirmed' as const };
    } catch (error) {
      cleanup.keep = true;
      const stage = step === 'install' ? 'built' : 'installed';
      const { message, reason } = verificationFailure(step, signal.aborted, error);
      throw new AppError(
        'COMMAND_FAILED',
        `${message} ${errorMessage(error)} Kept ${artifactPath}`,
        {
          ...build,
          ...reason,
          stage,
          bundleId,
          artifactPath,
          hint: retry(artifactPath),
        },
        error,
      );
    }
  };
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
  if (
    isInactiveLeaseError(error) ||
    isLeaseConnectionClosedError(error) ||
    isProviderInstanceEndedError(error) ||
    (error instanceof AppError &&
      error.details?.reason === CLOUD_ATTACHMENT_REASONS.sessionEnded.reason)
  )
    return {
      reason: VERIFICATION.lease,
      message:
        'Build finished. The device is no longer available. Run agent-device disconnect in this session, then connect again before retrying.',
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
