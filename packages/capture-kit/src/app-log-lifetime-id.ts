import { isCanonicalSessionSegment } from '@agent-device/host-kit/session-paths';

/**
 * Decodes the `lifetimeId` field of a persisted app-log descriptor: `{}` when it is absent (a
 * legacy, address-scoped descriptor), or undefined when it cannot name one lifetime directory.
 */
export function decodeAppLogLifetimeId(
  value: unknown,
): Readonly<{ lifetimeId?: string }> | undefined {
  if (value === undefined) return {};
  return typeof value === 'string' && isCanonicalSessionSegment(value)
    ? { lifetimeId: value }
    : undefined;
}
