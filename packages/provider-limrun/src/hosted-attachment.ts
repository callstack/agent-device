import { isLoopbackHostname } from '@agent-device/contracts/loopback-host';
import { AppError } from '@agent-device/kernel/errors';
import type { AttachmentInput } from 'agent-device/plugins';
import type { LimrunCredentials } from './credentials.ts';

/**
 * The credentials of a cloud-booked Limrun instance: the instance's own API URL and scoped token,
 * and on Android its ADB WebSocket on the same host. No account key ever applies to it.
 */
export function hostedLimrunCredentials(input: AttachmentInput): LimrunCredentials {
  const { apiUrl, adbWebSocketUrl, ...unused } = input.data;
  if (typeof apiUrl !== 'string' || !isSecureEndpoint(apiUrl, 'http') || hasAny(unused))
    throw invalidAttachment();
  if (input.platform === 'ios') {
    if (adbWebSocketUrl !== undefined) throw invalidAttachment();
    return { instances: { ios: { apiUrl, token: input.token } } };
  }
  // Android on this release needs the instance's ADB WebSocket.
  if (typeof adbWebSocketUrl !== 'string' || !matchesAdbAudience(apiUrl, adbWebSocketUrl))
    throw invalidAttachment();
  return { instances: { android: { apiUrl, token: input.token, adbUrl: adbWebSocketUrl } } };
}

function hasAny(value: object): boolean {
  return Object.keys(value).length > 0;
}

/** TLS, or plaintext only to a loopback host for local testing; never embedded credentials. */
function isSecureEndpoint(value: string, scheme: 'http' | 'ws'): boolean {
  const url = URL.parse(value);
  if (!url || url.username || url.password) return false;
  return (
    url.protocol === `${scheme}s:` ||
    (url.protocol === `${scheme}:` && isLoopbackHostname(url.hostname))
  );
}

/** The ADB WebSocket must reach the same origin as the instance API, under scheme mapping. */
function matchesAdbAudience(apiUrl: string, adbWebSocketUrl: string): boolean {
  if (!isSecureEndpoint(adbWebSocketUrl, 'ws')) return false;
  const mapped = new URL(adbWebSocketUrl);
  mapped.protocol = mapped.protocol === 'wss:' ? 'https:' : 'http:';
  return mapped.origin === new URL(apiUrl).origin;
}

function invalidAttachment(): AppError {
  return new AppError('COMMAND_FAILED', 'Invalid Limrun attachment.');
}
