import { AppError } from '@agent-device/kernel/errors';

const APP_GROUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateAppGroupId(appGroup: string): string {
  const trimmed = appGroup.trim();
  if (!trimmed || trimmed.includes('..') || !APP_GROUP_ID_PATTERN.test(trimmed)) {
    throw new AppError('INVALID_ARGS', `Invalid App Group identifier: ${JSON.stringify(appGroup)}`);
  }
  return trimmed;
}

export function normalizeAppGroupRemotePath(remotePath: string): string {
  const invalid =
    !remotePath.trim() || remotePath.includes('\0') || /^(?:[\\/]|[A-Za-z]:)/.test(remotePath);
  if (invalid) {
    throw new AppError('INVALID_ARGS', 'App Group remote path must be a non-empty relative path.');
  }
  const segments: string[] = [];
  for (const segment of remotePath.split(/[\\/]+/)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new AppError('INVALID_ARGS', 'App Group remote path must stay inside the container.');
    }
    segments.push(segment);
  }
  const normalized = segments.join('/');
  if (!normalized || normalized.startsWith('-')) {
    throw new AppError('INVALID_ARGS', 'App Group remote path must name a file inside container.');
  }
  return normalized;
}
