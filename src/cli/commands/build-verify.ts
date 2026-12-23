import fs from 'node:fs/promises';
import path from 'node:path';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import type { CliFlags } from '@agent-device/contracts/command';
import { AppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import { parseApplePlist } from '@agent-device/platform-apple/plist';
import { materializeInstallablePath } from '@agent-device/provision-kit/install-source';
import { writeStderr } from '../process-exit.ts';

const VERIFICATION = {
  // Select a booted iOS simulator that accepts install before starting a build.
  device: { reason: 'build_device_unavailable' },
  // The download was unsafe, ambiguous or did not contain an iOS simulator app.
  artifact: { reason: 'build_invalid_artifact' },
  // Install did not return the checked bundle on the selected session.
  install: { reason: 'build_install_failed' },
  // Open did not capture the installed app without activating the target.
  open: { reason: 'build_open_unconfirmed' },
  // The runner did not confirm the same app in the foreground.
  foreground: { reason: 'build_foreground_unconfirmed' },
} as const satisfies ReasonTable<'build'>;

async function hasGzipSignature(archivePath: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const handle = await fs.open(archivePath, 'r');
  try {
    const signature = Buffer.alloc(2);
    const { bytesRead } = await handle.read(signature, 0, signature.length, 0);
    signal?.throwIfAborted();
    return bytesRead === signature.length && signature[0] === 0x1f && signature[1] === 0x8b;
  } finally {
    await handle.close();
  }
}

async function unpack(file: string, outDir: string, signal: AbortSignal) {
  if (
    path.dirname(path.resolve(file)) !== outDir ||
    !(await fs.lstat(file)).isFile() ||
    !(await hasGzipSignature(file, signal))
  )
    throw new Error('Expected a downloaded gzip archive in the private output directory.');
  const archive = path.join(outDir, 'app.tar.gz');
  await fs.rename(file, archive);
  return materializeInstallablePath({
    source: { kind: 'path', path: archive },
    environment: {},
    signal,
    isInstallablePath: (candidate, stat) => stat.isDirectory() && candidate.endsWith('.app'),
    installableLabel: 'iOS simulator app',
  });
}

async function simulatorBundle(app: string, signal: AbortSignal) {
  const file = path.join(app, 'Info.plist');
  if ((await fs.stat(file)).size > 8 * 1024 * 1024) throw new Error('Info.plist exceeds 8 MiB.');
  const plist = parseApplePlist(await fs.readFile(file, { signal }));
  const id = plist?.CFBundleIdentifier;
  if (
    typeof id !== 'string' ||
    !/^[a-z0-9][a-z0-9.-]*$/i.test(id) ||
    plist?.DTPlatformName !== 'iphonesimulator'
  )
    throw new Error('Expected an iOS simulator bundle with an identifier.');
  return id;
}

export async function prepareVerification(
  client: AgentDeviceClient | null,
  flags: CliFlags,
  signal: AbortSignal,
) {
  if (!client) throw new AppError('COMMAND_FAILED', 'Select a simulator.', VERIFICATION.device);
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
    throw new AppError(
      'COMMAND_FAILED',
      `Cannot select the build device. ${errorMessage(error)}`,
      VERIFICATION.device,
      error,
    );
  });
  const selected = ready.device;
  if (
    selected.platform !== 'ios' ||
    selected.kind !== 'simulator' ||
    (selected.appleOs && !['ios', 'ipados'].includes(selected.appleOs)) ||
    (udid && selected.id !== udid) ||
    selected.target !== 'mobile' ||
    !selected.booted ||
    !ready.availableCommands.includes('install')
  )
    throw new AppError(
      'COMMAND_FAILED',
      'Select a booted iOS simulator that supports install.',
      VERIFICATION.device,
    );
  const scope = { ...selection, device: undefined, udid: selected.id };
  return async (file: string, outDir: string, build: Record<string, unknown>) => {
    let step: keyof typeof VERIFICATION = 'artifact';
    let bundleId: string | undefined;
    let app: Awaited<ReturnType<typeof unpack>> | undefined;
    try {
      app = await unpack(file, outDir, signal);
      bundleId = await simulatorBundle(app.installablePath, signal);
      step = 'install';
      const installed = await client.apps.install({ ...scope, appPath: app.installablePath });
      if (
        installed.platform !== 'ios' ||
        installed.bundleId !== bundleId ||
        installed.launchTarget !== bundleId
      )
        throw new Error('Install did not identify the checked bundle.');
      step = 'open';
      const opened = await client.apps.open({ ...scope, app: bundleId, snapshot: true });
      if (
        opened.session !== installed.identifiers.session ||
        (session && opened.session !== session) ||
        opened.device?.id !== selected.id ||
        opened.appBundleId !== bundleId ||
        opened.initialSnapshotError ||
        !Array.isArray(opened.snapshot?.nodes) ||
        opened.targetActivation ||
        opened.snapshot?.targetActivation
      )
        throw new Error('No independent first snapshot of the installed app.');
      step = 'foreground';
      const state = await client.command.appState(scope);
      if (
        state.platform !== 'ios' ||
        state.appBundleId !== bundleId ||
        state.source !== 'runner' ||
        state.state !== 'runningForeground' ||
        (state.device_udid && state.device_udid !== selected.id)
      )
        throw new Error('The runner did not confirm the installed app in the foreground.');
      return { stage: 'confirmed', bundleId, session: opened.session, udid: selected.id };
    } catch (error) {
      const stage = step === 'artifact' || step === 'install' ? 'built' : 'installed';
      throw new AppError(
        'COMMAND_FAILED',
        `App ${stage}, not confirmed. ${errorMessage(error)}`,
        { ...build, ...VERIFICATION[step], stage, bundleId },
        error,
      );
    } finally {
      await app
        ?.cleanup()
        .catch(() =>
          writeStderr(`Warning: Could not remove ${JSON.stringify(app?.installablePath)}.\n`),
        );
    }
  };
}
