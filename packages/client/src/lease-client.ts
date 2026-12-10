import type { HumanControlHold, Lease } from '@agent-device/contracts/client';
import type { InternalRequestOptions } from '@agent-device/contracts/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import { INTERNAL_COMMANDS } from '@agent-device/command-registry/catalog';
import { isRecord } from '@agent-device/kernel/record';
import {
  LEASE_DEVICE_SPEC_KEYS,
  leaseDeviceNeedsError,
  readLeaseDevice,
  requireLeaseDeviceSpec,
} from '@agent-device/contracts/lease-scope';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import { readOptionalString, readRequiredString } from './client-normalizers.ts';

export function createLeaseClient(
  execute: (
    command: string,
    positionals?: string[],
    options?: InternalRequestOptions,
  ) => Promise<Record<string, unknown>>,
): AgentDeviceClient['leases'] {
  const control = async (positionals: string[], options?: InternalRequestOptions) =>
    await execute(INTERNAL_COMMANDS.humanControl, positionals, options);
  return {
    allocate: async (options) => {
      const { spec } = requireLeaseDeviceSpec({ deviceNeeds: options.deviceNeeds });
      const data = await execute(INTERNAL_COMMANDS.leaseAllocate, [], {
        ...options,
        leaseId: options.leaseId,
      });
      const lease = normalizeLease(data);
      const reused = data.reused === true;
      const failure = leaseDeviceNeedsError(spec.deviceNeeds, lease.device?.needs, reused, {
        leaseId: lease.leaseId,
      });
      if (failure) {
        if (data.reused === false) await discardUnconfirmedLease(execute, options, lease, failure);
        throw failure;
      }
      return { ...lease, ...(typeof data.reused === 'boolean' ? { created: !reused } : {}) };
    },
    heartbeat: async (options) =>
      normalizeLease(await execute(INTERNAL_COMMANDS.leaseHeartbeat, [], options)),
    release: async (options) => {
      const data = await execute(INTERNAL_COMMANDS.leaseRelease, [], options);
      return {
        released: data.released === true,
        ...(data.absent === true ? { absent: true } : {}),
        provider: isRecord(data.provider) ? data.provider : undefined,
      };
    },
    humanControl: {
      list: async (options) => {
        const data = await control(['list'], options);
        if (!Array.isArray(data.holds))
          throw new AppError('COMMAND_FAILED', 'Daemon did not return human-control holds.');
        return data.holds.map(normalizeHumanControlHold);
      },
      put: async (id, input = {}, options) => {
        const data = await control(['put', id, JSON.stringify(input)], options);
        return normalizeHumanControlHold(data.hold);
      },
      remove: async (id, options) => (await control(['remove', id], options)).released === true,
    },
  };
}

async function discardUnconfirmedLease(
  execute: (
    command: string,
    positionals?: string[],
    options?: InternalRequestOptions,
  ) => Promise<Record<string, unknown>>,
  options: InternalRequestOptions,
  lease: Lease,
  failure: AppError,
): Promise<void> {
  const scope = {
    ...options,
    leaseId: lease.leaseId,
    leaseBackend: lease.backend,
    leaseProvider: lease.leaseProvider ?? options.leaseProvider,
    clientId: lease.clientId ?? options.clientId,
    deviceKey: lease.deviceKey ?? options.deviceKey,
  };
  for (const key of LEASE_DEVICE_SPEC_KEYS) delete scope[key];
  let released = false;
  try {
    const response = await execute(INTERNAL_COMMANDS.leaseRelease, [], scope);
    released = response.released === true;
  } catch {
    // Preserve the typed refusal even if the backend did not confirm discard.
  } finally {
    failure.details = { ...failure.details, released };
  }
}

function normalizeHumanControlHold(value: unknown): HumanControlHold {
  if (
    !isRecord(value) ||
    !isRecord(value.scope) ||
    (value.state !== 'active' && value.state !== 'activating') ||
    typeof value.createdAt !== 'number' ||
    typeof value.updatedAt !== 'number'
  ) {
    throw new AppError('COMMAND_FAILED', 'Daemon returned an invalid human-control hold.');
  }
  return {
    id: readRequiredString(value, 'id'),
    scope: {
      backend: readRequiredString(value.scope, 'backend') as HumanControlHold['scope']['backend'],
      leaseProvider: readOptionalString(value.scope, 'leaseProvider'),
      deviceKey: readRequiredString(value.scope, 'deviceKey'),
    },
    state: value.state,
    reason: readOptionalString(value, 'reason'),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(typeof value.expiresAt === 'number' ? { expiresAt: value.expiresAt } : {}),
  };
}

/** Why this client refuses a daemon answer it cannot turn into a lease. */
const LEASE_CLIENT_REFUSAL_REASONS = {
  // The daemon's lease answer is missing an identity field the client must key on.
  invalidResponse: { reason: 'INVALID_LEASE_RESPONSE' },
} as const satisfies ReasonTable<'leases'>;

function normalizeLease(data: Record<string, unknown>): Lease {
  const rawLease = data.lease;
  const leaseId = isRecord(rawLease) ? readOptionalString(rawLease, 'leaseId') : undefined;
  const tenantId = isRecord(rawLease) ? readOptionalString(rawLease, 'tenantId') : undefined;
  const runId = isRecord(rawLease) ? readOptionalString(rawLease, 'runId') : undefined;
  const backend = isRecord(rawLease) ? readOptionalString(rawLease, 'backend') : undefined;
  if (!isRecord(rawLease) || !leaseId || !tenantId || !runId || !backend) {
    throw new AppError('COMMAND_FAILED', 'Invalid lease response from daemon', {
      reason: LEASE_CLIENT_REFUSAL_REASONS.invalidResponse.reason,
      response: data,
    });
  }
  return {
    leaseId,
    tenantId,
    runId,
    backend: backend as Lease['backend'],
    leaseProvider: readOptionalString(rawLease, 'leaseProvider'),
    clientId: readOptionalString(rawLease, 'clientId'),
    deviceKey: readOptionalString(rawLease, 'deviceKey'),
    ...withLeaseDevice(readLeaseDevice(rawLease.device)),
    ...(rawLease.retainOnClose === true ? { retainOnClose: true } : {}),
    createdAt: typeof rawLease.createdAt === 'number' ? rawLease.createdAt : undefined,
    heartbeatAt: typeof rawLease.heartbeatAt === 'number' ? rawLease.heartbeatAt : undefined,
    expiresAt: typeof rawLease.expiresAt === 'number' ? rawLease.expiresAt : undefined,
  };
}

function withLeaseDevice(device: Lease['device']): Pick<Lease, 'device'> {
  return device ? { device } : {};
}
