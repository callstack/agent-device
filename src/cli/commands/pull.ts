import { resolveUserPath } from '@agent-device/host-kit/path-resolution';
import { AppError } from '@agent-device/kernel/errors';
import { pullIosAppGroupFile } from '../../platform-runtime/apple-app-group.ts';
import type { ClientCommandHandler } from './router-types.ts';
import { writeCommandOutput } from './shared.ts';

const SUPPORTED_PLATFORMS = new Set(['ios', 'apple']);

export const pullCommand: ClientCommandHandler = async ({ positionals, flags, host }) => {
  if (positionals.length !== 2 || !positionals[0] || !positionals[1]?.trim()) {
    throw new AppError(
      'INVALID_ARGS',
      'pull requires <remote-path> <local-path> and --app-group <group-id>.',
    );
  }
  const platform = flags.platform?.toLowerCase();
  if (platform && !SUPPORTED_PLATFORMS.has(platform)) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      `pull is currently supported only on iOS (got --platform ${flags.platform}).`,
      { platform: flags.platform },
    );
  }
  const appGroup = flags.appGroup?.trim();
  if (!appGroup) {
    throw new AppError('INVALID_ARGS', 'pull requires --app-group <group-id>.');
  }
  const [remotePath, rawOutPath] = positionals;
  const outPath = resolveUserPath(rawOutPath, { cwd: host.cwd, env: host.env });
  const result = await pullIosAppGroupFile({
    host,
    appGroup,
    remotePath,
    outPath,
    appBundleId: flags.targetApp,
    udid: flags.udid,
    deviceName: flags.device,
    iosSimulatorDeviceSet: flags.iosSimulatorDeviceSet,
  });
  await writeCommandOutput(
    flags,
    result,
    () =>
      `Pulled ${result.appGroup}:${result.remotePath} from ${result.deviceName} (${result.deviceId}) to ${result.localPath}`,
  );
  return true;
};
