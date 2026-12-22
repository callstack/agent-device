import { AppError } from '@agent-device/kernel/errors';

const MAX_APP_GROUP_ID_LENGTH = 255;
const APP_GROUP_ID_PATTERN = /^group\.[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BUILTIN_SIMULATOR_CONTAINER_TYPES = new Set(['app', 'data']);

function isValidAppGroupId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_APP_GROUP_ID_LENGTH &&
    !value.includes('..') &&
    !value.endsWith('.') &&
    APP_GROUP_ID_PATTERN.test(value)
  );
}

export function validateAppGroupId(appGroup: string): string {
  const trimmed = appGroup.trim();
  if (!isValidAppGroupId(trimmed)) {
    throw new AppError('INVALID_ARGS', `Invalid App Group identifier: ${JSON.stringify(appGroup)}`);
  }
  return trimmed;
}

export function assertSimulatorContainerType(containerType: string): string {
  const trimmed = containerType.trim();
  if (BUILTIN_SIMULATOR_CONTAINER_TYPES.has(trimmed)) {
    return trimmed;
  }
  if (!isValidAppGroupId(trimmed)) {
    throw new AppError(
      'INVALID_ARGS',
      `Invalid simulator container type: ${JSON.stringify(containerType)}`,
    );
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
