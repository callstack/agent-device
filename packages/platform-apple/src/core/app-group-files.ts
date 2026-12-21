import path from 'node:path';
import { hostFileStat, realHostPath } from '@agent-device/host-kit/host-file';
import { AppError } from '@agent-device/kernel/errors';

export type AppGroupFileCopyRequest = Readonly<{
  appGroup: string;
  remotePath: string;
  outPath: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}>;

export type SimulatorAppGroupFileCopyRequest = Readonly<
  AppGroupFileCopyRequest & {
    appBundleId: string;
  }
>;

const APP_GROUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateAppGroupId(appGroup: string): string {
  const trimmed = appGroup.trim();
  if (!trimmed || trimmed.includes('..') || !APP_GROUP_ID_PATTERN.test(trimmed)) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid App Group identifier: ${JSON.stringify(appGroup)}`,
      {
        appGroup,
      },
    );
  }
  return trimmed;
}

export function normalizeAppGroupRemotePath(remotePath: string): string {
  if (!remotePath || remotePath.trim().length === 0) {
    throw new AppError('INVALID_ARGS', 'App Group remote path must not be empty.', { remotePath });
  }
  if (remotePath.includes('\0')) {
    throw new AppError('INVALID_ARGS', 'App Group remote path must not contain NUL bytes.', {
      remotePath,
    });
  }
  if (remotePath.startsWith('/') || remotePath.startsWith('\\') || /^[A-Za-z]:/.test(remotePath)) {
    throw new AppError('INVALID_ARGS', 'App Group remote path must be relative to the container.', {
      remotePath,
    });
  }
  const segments: string[] = [];
  for (const segment of remotePath.split(/[\\/]+/)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new AppError(
        'INVALID_ARGS',
        'App Group remote path must not traverse outside the container.',
        { remotePath },
      );
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new AppError(
      'INVALID_ARGS',
      'App Group remote path must name a file inside the container.',
      { remotePath },
    );
  }
  const normalized = segments.join('/');
  if (normalized.startsWith('-')) {
    throw new AppError('INVALID_ARGS', 'App Group remote path must not start with "-".', {
      remotePath,
    });
  }
  return normalized;
}

export function requireAppGroupOutPath(outPath: string): string {
  const trimmed = outPath.trim();
  if (!trimmed) {
    throw new AppError('INVALID_ARGS', 'App Group destination path must not be empty.');
  }
  return trimmed;
}

export function requireAppGroupBundleId(appBundleId: string): string {
  const trimmed = appBundleId.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('\0')) {
    throw new AppError('INVALID_ARGS', 'Simulator App Group lookup requires a valid bundle ID.', {
      appBundleId,
    });
  }
  return trimmed;
}

function isStrictlyInsideRoot(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export async function resolveContainedAppGroupSourcePath(
  containerRoot: string,
  remotePath: string,
): Promise<string> {
  const normalizedRemotePath = normalizeAppGroupRemotePath(remotePath);
  if (!path.isAbsolute(containerRoot)) {
    throw new AppError('COMMAND_FAILED', 'App Group container root must be an absolute path.', {
      containerRoot,
    });
  }
  const realRoot = await realHostPath(containerRoot);
  const candidate = path.resolve(realRoot, ...normalizedRemotePath.split('/'));
  if (!isStrictlyInsideRoot(candidate, realRoot)) {
    throw new AppError('INVALID_ARGS', 'App Group remote path escapes the container root.', {
      remotePath,
    });
  }
  const realTarget = await realHostPath(candidate);
  if (!isStrictlyInsideRoot(realTarget, realRoot)) {
    throw new AppError(
      'INVALID_ARGS',
      'App Group remote path resolves outside the container root.',
      { remotePath },
    );
  }
  const stats = await hostFileStat(realTarget);
  if (!stats.isFile()) {
    throw new AppError('INVALID_ARGS', 'App Group remote path must refer to a regular file.', {
      remotePath,
    });
  }
  return realTarget;
}
