import { settleWithin } from '@agent-device/host-kit/settle-within';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { CloudSessionBinding } from '@agent-device/remote/remote-connection-state';
import { CLOUD_AUTH_TIMEOUT_MS } from '../cloud-auth-request.ts';
import type { CloudBuildReceipt } from './build-receipt.ts';
import {
  matchesHostedCloudAccount,
  resolveHostedCloudAccess,
  type HostedCloudAccess,
} from './cloud-access.ts';
import {
  bookingDeadline,
  readCloudConnectionQuietly,
  samePairedBooking,
  tryWithConnectionLock,
  writeCloudConnection,
  type CloudConnectionRecord,
  type ConnectionLocation,
} from './cloud-connection-record.ts';
import { postCloudReadinessReceipt, postCloudReceipt } from './cloud-session-api.ts';

const RECEIPT_TIMEOUT_MS = 1_000;

/**
 * Sends the committed readiness observation once, within its short cap. An accepted or
 * definitively rejected receipt leaves the record; any other answer keeps it for later activity.
 * It never changes a command outcome.
 */
async function sendHostedReceipt(
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
): Promise<void> {
  if (record.phase !== 'committed' || !record.receipt || !record.id) return;
  const outcome = await postCloudReadinessReceipt(
    access,
    record.id,
    record.generation,
    record.receipt,
  );
  if (outcome === 'unconfirmed') return;
  const forget = () => {
    const current = readCloudConnectionQuietly(location);
    if (current?.generation !== record.generation || !current.receipt) return;
    const { receipt: _receipt, ...rest } = current;
    writeCloudConnection(location, rest);
  };
  await tryWithConnectionLock(location, forget);
}

export function cloudReceiptsEnabled(host: HostEnvironment) {
  return host.env.AGENT_DEVICE_NO_CLOUD_RECEIPTS !== '1';
}

/** Sends the receipt within the exit cap. It never fails the caller. */
export async function sendReceiptWithin(
  host: HostEnvironment,
  location: ConnectionLocation,
  record: CloudConnectionRecord,
  access: HostedCloudAccess,
): Promise<void> {
  if (!cloudReceiptsEnabled(host)) return;
  await settleWithin(() => sendHostedReceipt(location, record, access), RECEIPT_TIMEOUT_MS).catch(
    () => undefined,
  );
}

type BuildReceiptSender = (receipt: CloudBuildReceipt) => Promise<void>;

function currentBooking(location: ConnectionLocation, binding: CloudSessionBinding) {
  const record = readCloudConnectionQuietly(location);
  if (
    record?.phase === 'committed' &&
    samePairedBooking(binding, record) &&
    binding.baseUrl === record.origin
  )
    return record;
}

function buildSender(
  location: ConnectionLocation,
  binding: CloudSessionBinding,
  access: HostedCloudAccess,
): BuildReceiptSender {
  return async (receipt) => {
    if (access.expiresAt !== undefined && !(Date.parse(access.expiresAt) > Date.now())) return;
    if (!currentBooking(location, binding)) return;
    await settleWithin(
      () => postCloudReceipt(access, binding.id, binding.generation, 'build-receipts', receipt),
      RECEIPT_TIMEOUT_MS,
    ).catch(() => undefined);
  };
}

/** A stored login can rotate. The build must await this exchange and its write before starting. */
export function startSessionReceipts(
  host: HostEnvironment,
  location: ConnectionLocation,
  binding: CloudSessionBinding,
  building: boolean,
) {
  if (!cloudReceiptsEnabled(host)) return;
  const record = currentBooking(location, binding);
  if (!record || (!building && !record.receipt)) return;
  const access = resolveHostedCloudAccess({
    env: host.env,
    stateDir: location.stateDir,
    savedOrigin: record.origin,
    interactive: false,
    silent: true,
    optionalLoginUntil: building
      ? Date.parse(bookingDeadline(record, binding)) - CLOUD_AUTH_TIMEOUT_MS
      : undefined,
  })
    .then((value) =>
      record.accountBinding && matchesHostedCloudAccount(value, record.accountBinding)
        ? value
        : undefined,
    )
    .catch(() => undefined);
  const readiness = record.receipt
    ? settleWithin(async () => {
        const auth = await access;
        if (auth) await sendHostedReceipt(location, record, auth);
      }, RECEIPT_TIMEOUT_MS).catch(() => undefined)
    : undefined;
  const build = building
    ? access.then((auth) => auth && buildSender(location, binding, auth))
    : undefined;
  return { readiness, build };
}
