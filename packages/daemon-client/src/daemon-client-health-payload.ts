import type { DaemonHealthPayload } from '@agent-device/contracts/daemon-http';
import { readDaemonCapabilities } from '@agent-device/daemon-contracts/daemon-resolution';
import { AppError } from '@agent-device/kernel/errors';
import type { DaemonInfo } from './daemon-client-metadata.ts';

export type RemoteDaemonHealth = {
  reachable: boolean;
  statusCode?: number;
  service?: string;
  version?: string;
  rpcProtocolVersion?: number;
  instanceId?: string;
  hostArch?: string;
  capabilities?: DaemonInfo['capabilities'];
  /** The daemon behind a proxy, as the proxy's health reported it. */
  upstream?: RemoteDaemonHealthLink;
  /** The probe ran out of its time budget before an answer, rather than failing outright. */
  timedOut?: true;
};

export type RemoteDaemonHealthLink = Pick<
  RemoteDaemonHealth,
  'service' | 'version' | 'rpcProtocolVersion' | 'instanceId' | 'hostArch' | 'capabilities'
>;

export type DaemonHttpHealth = RemoteDaemonHealth & { credentialRefusal?: AppError };

export function readHealthPayload(
  body: string,
  remoteStatusCode: number | undefined,
): Omit<DaemonHttpHealth, 'reachable' | 'statusCode'> {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (
      remoteStatusCode === 400 &&
      parsed.ok === false &&
      parsed.code === 'INVALID_ARGS' &&
      typeof parsed.error === 'string' &&
      typeof parsed.details === 'object' &&
      parsed.details !== null &&
      'reason' in parsed.details &&
      parsed.details.reason === 'insecure_credential_transport'
    ) {
      return {
        credentialRefusal: new AppError('INVALID_ARGS', parsed.error, {
          reason: parsed.details.reason,
          hint: typeof parsed.hint === 'string' ? parsed.hint : undefined,
          dispatched: 'no',
        }),
      };
    }
    const upstream =
      parsed.upstream && typeof parsed.upstream === 'object'
        ? readHealthLink(parsed.upstream as Record<string, unknown>)
        : undefined;
    return {
      ...readHealthLink(parsed),
      ...(upstream ? { upstream } : {}),
    };
  } catch {
    return {};
  }
}

export function readHealthLink(parsed: Record<string, unknown>): RemoteDaemonHealthLink {
  return {
    service: isHealthService(parsed.service) ? parsed.service : undefined,
    version: readHealthVersion(parsed.version),
    rpcProtocolVersion:
      typeof parsed.rpcProtocolVersion === 'number' ? parsed.rpcProtocolVersion : undefined,
    ...(typeof parsed.instanceId === 'string' ? { instanceId: parsed.instanceId } : {}),
    ...(typeof parsed.hostArch === 'string' ? { hostArch: parsed.hostArch } : {}),
    ...(parsed.capabilities === undefined
      ? {}
      : { capabilities: readDaemonCapabilities(parsed.capabilities) }),
  };
}

// The remote picks what /health says and agents read the refusal built from it, so only a service
// the contract names and a version-shaped string are kept; anything else reads as absent.
const HEALTH_SERVICES: Readonly<Record<DaemonHealthPayload['service'], true>> = {
  'agent-device-daemon': true,
  'agent-device-proxy': true,
};
const HEALTH_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const HEALTH_VERSION_MAX_LENGTH = 64;

function isHealthService(value: unknown): value is DaemonHealthPayload['service'] {
  return typeof value === 'string' && Object.hasOwn(HEALTH_SERVICES, value);
}

function readHealthVersion(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= HEALTH_VERSION_MAX_LENGTH &&
    HEALTH_VERSION.test(value)
    ? value
    : undefined;
}
