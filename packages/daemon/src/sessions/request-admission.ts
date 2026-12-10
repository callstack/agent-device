import type { HostEnvironment } from '@agent-device/kernel/source-value';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { isMacOs, type DeviceInfo } from '@agent-device/kernel/device';
import { shellQuoteIfNeeded } from '@agent-device/kernel/device-shell';
import { readMacOsAppBackend, type MacOsAppBackend } from '@agent-device/contracts/session';
import { isTenantOwnedSessionName, normalizeTenantId } from '@agent-device/contracts/daemon-http';
import { resolveSessionIsolationMode } from '../core/config.ts';
import { thrownBeforeDispatch } from '../execution/request-dispatch-disclosure.ts';
import { tenantScopedSessionName } from '../core/session-tenant-scope.ts';
import {
  isAppLeaseAllowed,
  isLeaseAdmissionExempt,
  isHumanControlMutation,
  resolveSessionlessLeaseAdmissionExemption,
} from '../core/daemon-command-registry.ts';
import type { DeviceLease, ProviderAppCatalog } from '@agent-device/contracts/device';
import {
  findMissingProxyLeaseFields,
  resolveLeaseScope,
  resolveRequestOrSessionLeaseScope,
} from '../core/lease-context.ts';
import { leaseScopeToHeartbeatRequest } from '@agent-device/contracts/lease-scope';
import type { LeaseRegistry } from '../resources/lease-registry.ts';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { SessionState } from '../core/session-state.ts';
import { assertMacOsAppLeaseAdmitsRequest } from '../resources/macos-app-lease.ts';
import { assertDaemonPolicyAdmitsLease, DAEMON_POLICY_REASONS } from '../core/daemon-policy.ts';
import type { DaemonPolicy } from '@agent-device/daemon-contracts/daemon-policy-file';

const MACOS_APP_BACKEND_ADMISSION_REASONS = {
  // The caller's `AGENT_DEVICE_MACOS_APP_BACKEND` names another backend than the running daemon
  // uses; stop the daemon and rerun.
  mismatch: { reason: 'macos-app-backend-mismatch' },
  // The caller's or the daemon's `AGENT_DEVICE_MACOS_APP_BACKEND` names no known backend.
  invalid: { reason: 'macos-app-backend-invalid' },
} as const satisfies ReasonTable<'request admission'>;

/**
 * The caller's backend from request meta. A value that is not a non-blank string names no backend,
 * as an unset variable does, so the caller takes the daemon's.
 */
export function readRequestedMacOsAppBackend(req: DaemonRequest): string | undefined {
  const raw: unknown = req.meta?.macOsAppBackend;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : undefined;
}

/**
 * ADR 0031: the daemon reads `AGENT_DEVICE_MACOS_APP_BACKEND` from its own environment. A caller
 * whose shell names another backend must not have its macOS request run on the daemon's. Only a
 * macOS device reads either value, so a bad value or a difference never fails another platform.
 */
export function assertMacOsAppBackendMatches(params: {
  requested: string | undefined;
  device: DeviceInfo;
  env: HostEnvironment['env'];
  stateDir: string;
}): void {
  const { requested, device, env } = params;
  if (requested === undefined || !isMacOs(device)) return;
  // Every failure here precedes the device, so it says so: `open` would otherwise report `unknown`.
  try {
    const requestedBackend = readAdmittedMacOsAppBackend(() => requested);
    const daemonBackend = readAdmittedMacOsAppBackend((name) => env[name]);
    if (requestedBackend === daemonBackend) return;
    throw new AppError(
      'INVALID_ARGS',
      `The running daemon uses the ${daemonBackend} macOS app backend, but AGENT_DEVICE_MACOS_APP_BACKEND in this shell is ${requestedBackend}.`,
      {
        reason: MACOS_APP_BACKEND_ADMISSION_REASONS.mismatch.reason,
        requestedBackend,
        daemonBackend,
        hint: `Stop it with agent-device daemon stop --state-dir ${shellQuoteIfNeeded(params.stateDir)}, then rerun the command so a new daemon starts with this shell's environment.`,
      },
    );
  } catch (error) {
    throw thrownBeforeDispatch(error);
  }
}

/** `readMacOsAppBackend` whose refusal of an unknown value carries a reason callers can recognize. */
function readAdmittedMacOsAppBackend(
  readEnvironment: (name: string) => string | undefined,
): MacOsAppBackend {
  try {
    return readMacOsAppBackend(readEnvironment);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    throw new AppError(
      error.code,
      error.message,
      { ...error.details, reason: MACOS_APP_BACKEND_ADMISSION_REASONS.invalid.reason },
      error,
    );
  }
}

const DEVICE_ADMISSION_REFUSAL_REASONS: ReadonlySet<unknown> = new Set([
  MACOS_APP_BACKEND_ADMISSION_REASONS.mismatch.reason,
  MACOS_APP_BACKEND_ADMISSION_REASONS.invalid.reason,
  DAEMON_POLICY_REASONS.denied.reason,
]);

/**
 * Whether a request's device admission refused the device: the ADR 0031 backend check or any ADR
 * 0029 policy denial. Such a refusal says the request may not use the device, so a caller that
 * treats runtime facts as advisory must still report it.
 */
export function isDeviceAdmissionRefusal(error: unknown): boolean {
  return error instanceof AppError && DEVICE_ADMISSION_REFUSAL_REASONS.has(error.details?.reason);
}

/** Names the session a request runs in. */
const LEASE_ADMISSION_REASONS = {
  // The lease scope of the request differs from the lease of its session; `details.field` names the
  // field.
  sessionMismatch: { reason: 'LEASE_SESSION_MISMATCH' },
} as const satisfies ReasonTable<'leases'>;

export function scopeRequestSession(req: DaemonRequest): DaemonRequest {
  const isolation = resolveSessionIsolationMode(
    req.meta?.sessionIsolation ?? req.flags?.sessionIsolation,
  );
  const rawTenant = req.meta?.tenantId ?? req.flags?.tenant;
  const tenant = normalizeTenantId(rawTenant);

  if (rawTenant && !tenant) {
    throw new AppError(
      'INVALID_ARGS',
      'Invalid tenant id. Use 1-128 chars: letters, numbers, dot, underscore, hyphen.',
    );
  }
  if (isolation !== 'tenant') {
    return req;
  }
  if (!tenant) {
    throw new AppError(
      'INVALID_ARGS',
      'session isolation mode tenant requires --tenant (or meta.tenantId).',
    );
  }
  const requestedSession = req.session || 'default';
  if (isTenantOwnedSessionName(tenant, requestedSession)) {
    return {
      ...req,
      meta: {
        ...req.meta,
        tenantId: tenant,
        sessionIsolation: isolation,
      },
    };
  }
  return {
    ...req,
    session: tenantScopedSessionName(tenant, requestedSession),
    meta: {
      ...req.meta,
      tenantId: tenant,
      sessionIsolation: isolation,
    },
  };
}

export function assertRequestLeaseAdmission(
  req: DaemonRequest,
  leaseRegistry: LeaseRegistry,
  session: SessionState | undefined,
  options: Readonly<{
    env: HostEnvironment['env'];
    providerAppCatalog?: ProviderAppCatalog;
    daemonPolicy?: DaemonPolicy;
  }>,
): DeviceLease | undefined {
  if (isExemptFromLeaseAdmission(req, leaseRegistry, session, options.daemonPolicy)) {
    return undefined;
  }
  const requestLeaseScope = resolveLeaseScope(req);
  assertProxyOpenLeaseMetadata(req, requestLeaseScope);
  const sessionLease = session?.lease;
  if (options.daemonPolicy?.requiredLeaseBackend) {
    const leased = Boolean(resolveRequestOrSessionLeaseScope(req, session).leaseId);
    const lease = leased ? admitLease(req, leaseRegistry, session, options.env) : undefined;
    assertDaemonPolicyAdmitsLease(options.daemonPolicy, lease);
    return lease;
  }
  if (
    session === undefined &&
    !requestLeaseScope.leaseId &&
    hasSessionlessLeaseAdmissionExemption(req, options.providerAppCatalog)
  ) {
    return undefined;
  }
  if (req.command === 'human_control' && !sessionLease && !requestLeaseScope.leaseId) {
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'Takeover requires an active remote device lease. Local takeover is not supported.',
    );
  }
  if (req.command !== 'human_control' && !sessionLease && req.meta?.sessionIsolation !== 'tenant') {
    if (!requestLeaseScope.leaseId) return undefined;
    if (!requestLeaseScope.tenantId && !requestLeaseScope.runId) return undefined;
  }
  return admitLease(req, leaseRegistry, session, options.env);
}

function admitLease(
  req: DaemonRequest,
  leaseRegistry: LeaseRegistry,
  session: SessionState | undefined,
  env: HostEnvironment['env'],
): DeviceLease {
  const named = resolveLeaseScope(req);
  // A request that names another lease than its session's is a mismatch only while that lease is
  // live. An ended one is the typed inactive refusal, so a client with a replaced lease reallocates.
  if (named.leaseId && session?.lease && named.leaseId !== session.lease.leaseId) {
    leaseRegistry.assertLeaseActive(named.leaseId);
  }
  assertRequestSessionLeaseMatches(named, session?.lease);
  const leaseScope = resolveRequestOrSessionLeaseScope(req, session);
  leaseRegistry.assertLeaseAdmission(leaseScopeToHeartbeatRequest(leaseScope));
  // Admission renews for the window the lease already carries, or the window this request named.
  // Naming a proxy-specific default here used to shorten every lease allocated above it — a client
  // that rented a device for longer than the default lost it on the next admitted command (#2946).
  const lease = leaseRegistry.heartbeatLease(leaseScopeToHeartbeatRequest(leaseScope));
  assertMacOsAppLeaseAdmitsRequest(lease, req, session, env);
  if (isHumanControlMutation(req)) leaseRegistry.assertHumanControlAdmission(lease);
  return lease;
}

/**
 * A daemon that requires a lease, or a request in a `macos-app` lease's scope, admits only the
 * commands that opt into app leases; a lease-admission exemption does not carry past it.
 */
function isExemptFromLeaseAdmission(
  req: DaemonRequest,
  leaseRegistry: LeaseRegistry,
  session: SessionState | undefined,
  daemonPolicy: DaemonPolicy | undefined,
): boolean {
  if (!isLeaseAdmissionExempt(req.command)) return false;
  if (isAppLeaseAllowed(req.command)) return true;
  return !isConfinedToAppLease(req, leaseRegistry, session, daemonPolicy);
}

export function isConfinedToAppLease(
  req: DaemonRequest,
  leaseRegistry: LeaseRegistry,
  session: SessionState | undefined,
  daemonPolicy: DaemonPolicy | undefined,
): boolean {
  if (daemonPolicy?.requiredLeaseBackend) return true;
  const scope = resolveRequestOrSessionLeaseScope(req, session);
  if (scope.leaseBackend === 'macos-app') return true;
  return (
    scope.leaseId !== undefined && leaseRegistry.inspectLeaseBackend(scope.leaseId) === 'macos-app'
  );
}

function hasSessionlessLeaseAdmissionExemption(
  req: DaemonRequest,
  providerAppCatalog: ProviderAppCatalog | undefined,
): boolean {
  const exemption = resolveSessionlessLeaseAdmissionExemption(req);
  if (exemption?.kind === 'unconditional') return true;
  return (
    exemption?.kind === 'provider-app-catalog' &&
    providerAppCatalog?.supports(exemption.provider) === true
  );
}

export function assertRequestLeaseAdmissionPreflight(req: DaemonRequest): void {
  if (isLeaseAdmissionExempt(req.command)) return;
  assertProxyOpenLeaseMetadata(req, resolveLeaseScope(req));
}

function assertProxyOpenLeaseMetadata(
  req: DaemonRequest,
  requestLeaseScope: ReturnType<typeof resolveLeaseScope>,
): void {
  if (req.command !== 'open') return;
  const missing = findMissingProxyLeaseFields(requestLeaseScope);
  if (missing.length === 0) return;
  throw new AppError(
    'INVALID_ARGS',
    'Proxy open requires leaseId, tenantId, runId, clientId, and deviceKey lease metadata.',
    { missing },
  );
}

function assertRequestSessionLeaseMatches(
  requestLeaseScope: ReturnType<typeof resolveLeaseScope>,
  sessionLease: SessionState['lease'] | undefined,
): void {
  if (!sessionLease) return;
  assertMatchingLeaseField('leaseId', requestLeaseScope.leaseId, sessionLease.leaseId);
  assertMatchingLeaseField('tenantId', requestLeaseScope.tenantId, sessionLease.tenantId);
  assertMatchingLeaseField('runId', requestLeaseScope.runId, sessionLease.runId);
  assertMatchingLeaseField(
    'leaseProvider',
    requestLeaseScope.leaseProvider,
    sessionLease.leaseProvider,
  );
  assertMatchingLeaseField('clientId', requestLeaseScope.clientId, sessionLease.clientId);
  assertMatchingLeaseField('deviceKey', requestLeaseScope.deviceKey, sessionLease.deviceKey);
}

function assertMatchingLeaseField(
  field: string,
  requestValue?: string,
  sessionValue?: string,
): void {
  if (!requestValue || !sessionValue || requestValue === sessionValue) return;
  throw new AppError('UNAUTHORIZED', `Lease does not match session owner (${field})`, {
    reason: LEASE_ADMISSION_REASONS.sessionMismatch.reason,
    field,
  });
}
