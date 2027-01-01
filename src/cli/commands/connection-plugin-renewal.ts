import { isCloudPlatform } from '@agent-device/contracts/hosted-attachment';
import { AppError, CLOUD_ATTACHMENT_REASONS } from '@agent-device/kernel/errors';
import type {
  CloudSessionBinding,
  RemoteConnectionState,
} from '@agent-device/remote/remote-connection-state';
import type { HostedCloudAccess } from '../connection/cloud-access.ts';
import { reattachCloudSession } from '../connection/cloud-session-reattach.ts';
import {
  readSavedCloudAttachment,
  replacePluginAttachment,
} from '../connection/cloud-attachment.ts';
import {
  hostedPluginAttachMode,
  inspectHostedAttachment,
  stopHostedPluginDaemon,
} from '../connection/cloud-plugin-attachment.ts';
import {
  attachmentInput,
  type PluginCloudAttachment,
} from '../connection/cloud-attachment-schema.ts';
import {
  bookingDeadline,
  cloudConnectionUnavailable,
  CLOUD_CONNECTION_REASONS,
  readCloudConnection,
  writeCloudConnection,
  type CloudConnectionRecord,
  type ConnectionLocation,
} from '../connection/cloud-connection-record.ts';
import { HOSTED_READINESS_REASONS, type ConnectBudget } from '../connection/hosted-readiness.ts';
import type { ConnectTimings } from '../connection/connect-timings.ts';
import { CLOUD_SESSION_API_REASONS } from '../connection/cloud-session-api-reasons.ts';
import type { ClientCommandHandler } from './router-types.ts';

type ConnectionCommandParams = Parameters<ClientCommandHandler>[0];

/**
 * A connect renews a credential that ends within this lead of now, while the booking runs past it,
 * so the readiness check and the commands after it do not run into its expiry.
 */
const RENEWAL_LEAD_MS = 5 * 60_000;

type PluginRenewal = {
  location: ConnectionLocation;
  state: RemoteConnectionState;
  binding: CloudSessionBinding;
  access: HostedCloudAccess;
  params: ConnectionCommandParams;
  budget: ConnectBudget;
  timings: ConnectTimings;
};

export function isTokenRejection(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === CLOUD_ATTACHMENT_REASONS.tokenRejected.reason
  );
}

/** The current record of the renewal's generation, read fresh under the connection lock. */
function readRenewalRecord({ location, binding }: PluginRenewal): CloudConnectionRecord {
  const record = readCloudConnection(location);
  if (record?.generation !== binding.generation || binding.plugin === undefined)
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  return record;
}

/**
 * What a connect's renewal check did: nothing, a renewal, or a reattach the service refused without
 * issuing a credential. Each of the last two is the connect's one reattach.
 */
export type PluginSettlement = 'current' | 'renewed' | Readonly<{ refusal: unknown }>;

/**
 * Brings the plugin attachment to a usable revision before the readiness check, and returns
 * what it did. A credential that ends within the renewal lead, before the booking deadline,
 * is renewed. After an interrupted renewal, a saved replacement that is still valid is verified
 * under the fence; an expiring one, or a renewal interrupted before its replacement was saved, is
 * renewed again.
 */
export async function settlePluginAttachment(renewal: PluginRenewal): Promise<PluginSettlement> {
  const { location, binding } = renewal;
  const record = readRenewalRecord(renewal);
  const saved = readSavedCloudAttachment(location, binding);
  // An attachment the plugin cannot drive is refused with its hint before any renewal or fence.
  if (saved.attachment.kind === 'plugin')
    await inspectPluginAttachment(
      renewal.params.host.env,
      binding,
      saved.attachment,
      renewal.state.platform,
    );
  const expiring =
    saved.attachment.kind === 'plugin' && endsBeforeDeadline(saved.attachment.expiresAt, binding);
  const marker = record.attachmentRefresh;
  const replaced = marker !== undefined && (saved.revision ?? 1) >= marker.revision;
  if (!expiring && (!marker || replaced)) {
    if (marker && !marker.issued)
      writeCloudConnection(location, {
        ...record,
        attachmentRefresh: { revision: marker.revision, issued: true },
      });
    return 'current';
  }
  const stillValid =
    saved.attachment.kind === 'plugin' && Date.parse(saved.attachment.expiresAt) > Date.now();
  try {
    await renewal.timings.measure('renewal', () => renewPluginAttachment(renewal));
  } catch (error) {
    // The service issued nothing, so the saved credential stays in use until it is renewed later.
    if (marker || !stillValid || !issuedNothing(error)) throw error;
    clearRefreshFence(location, binding.generation);
    return { refusal: error };
  }
  return 'renewed';
}

/**
 * Reads the guest, and on the typed rejection of the scoped credential reattaches once: at most one
 * reattach per connect. After a settled renewal the rejection stands, and after a refused one the
 * refusal does. `settled` is absent for a session without a plugin attachment.
 */
export async function observeRenewingOnce<T>(
  observe: () => Promise<T>,
  settled: PluginSettlement | undefined,
  renewal: PluginRenewal,
): Promise<T> {
  try {
    return await observe();
  } catch (error) {
    if (settled === undefined || !isTokenRejection(error)) throw error;
    if (settled !== 'current') throw settled === 'renewed' ? error : settled.refusal;
    await renewal.timings.measure('renewal', () => renewPluginAttachment(renewal));
    return await observe();
  }
}

/** A reattach the service refused before it issued a credential, so the saved one still works. */
function issuedNothing(error: unknown): boolean {
  const reason = error instanceof AppError ? error.details?.reason : undefined;
  return (
    reason === CLOUD_SESSION_API_REASONS.vendorUnavailable.reason ||
    reason === CLOUD_SESSION_API_REASONS.clientUpgradeRequired.reason
  );
}

/** Whether a credential ends within the renewal lead while the booking runs past it. */
function endsBeforeDeadline(expiresAt: string, binding: CloudSessionBinding): boolean {
  const ends = Date.parse(expiresAt);
  return ends <= Date.now() + RENEWAL_LEAD_MS && ends < Date.parse(binding.deadlineAt);
}

/**
 * Renews the scoped credential of a plugin attachment by booking id, under the connection lock.
 * The fence blocks every command first and the generation's daemon stops, so no request uses the
 * old credential once the service rotates it. The fence stays until the readiness check verifies
 * the device on the new revision. After issuance the old credential is never trusted again.
 */
export async function renewPluginAttachment(renewal: PluginRenewal): Promise<void> {
  const { location, state, binding, access, params, budget } = renewal;
  const platform = state.platform;
  const record = readRenewalRecord(renewal);
  if (binding.plugin === undefined || !isCloudPlatform(platform))
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  const saved = readSavedCloudAttachment(location, binding);
  const attachMode = await hostedPluginAttachMode(binding.plugin, params.host.env);
  const revision = (saved.revision ?? 1) + 1;
  writeCloudConnection(location, { ...record, attachmentRefresh: { revision } });
  await stopHostedPluginDaemon(location, record.generation, params.host);
  const { attachment, deadlineAt } = await reattachCloudSession(
    access,
    {
      id: binding.id,
      platform,
      plugin: binding.plugin,
      deadlineAt: bookingDeadline(record, binding),
      ...(attachMode ? { attachMode } : {}),
    },
    budget.signal,
  ).catch((error: unknown) => {
    throw budget.stopError('renewal', error) ?? error;
  });
  // A renewal never moves the session to another device. The fence stays on a changed assignment.
  const { assignment } = await inspectPluginAttachment(
    params.host.env,
    binding,
    attachment,
    platform,
  );
  if (record.assignment === undefined || assignment !== record.assignment) {
    throw new AppError('COMMAND_FAILED', 'The renewed attachment names a different device.', {
      reason: HOSTED_READINESS_REASONS.targetMismatch.reason,
      stage: 'renewal',
      hint: 'Run agent-device disconnect in this session, then connect again.',
    });
  }
  budget.assertOpen('renewal');
  // Saved first, so a renewal interrupted after the replacement still has the new booking end.
  const renewed = { ...record, deadlineAt };
  writeCloudConnection(location, { ...renewed, attachmentRefresh: { revision } });
  replacePluginAttachment(location, record.generation, attachment, revision);
  writeCloudConnection(location, { ...renewed, attachmentRefresh: { revision, issued: true } });
}

export async function inspectPluginAttachment(
  env: NodeJS.ProcessEnv,
  binding: CloudSessionBinding,
  attachment: PluginCloudAttachment,
  platform: RemoteConnectionState['platform'],
) {
  if (!isCloudPlatform(platform))
    throw cloudConnectionUnavailable(CLOUD_CONNECTION_REASONS.changed.reason);
  return await inspectHostedAttachment(
    attachment.plugin,
    attachmentInput(attachment, { ...binding, platform }),
    env,
  );
}

/** Lifts the renewal fence once the readiness check verified the device on the new revision. */
export function clearRefreshFence(location: ConnectionLocation, generation: string): void {
  const record = readCloudConnection(location);
  if (record?.generation !== generation || !record.attachmentRefresh) return;
  const { attachmentRefresh: _verified, ...rest } = record;
  writeCloudConnection(location, rest);
}
