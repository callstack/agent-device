import { fetchCloudApi } from '../cloud-response.ts';
import {
  assertSafeAllocationId,
  invalidSession,
  isSessionId,
  SESSIONS_PATH,
  type CloudAccess,
} from './cloud-session-api.ts';
import type { CloudReceiptDevice } from './cloud-session-labels.ts';

const READINESS_RECEIPT_TIMEOUT_MS = 2_000;

export type ReadinessReceiptOutcome = 'accepted' | 'rejected' | 'unconfirmed';

/**
 * Reports one readiness observation with the original create key. 204 accepts it, also on replay;
 * 404, 409 and 422 reject it for good. Any other answer leaves the receipt for a later attempt.
 * A cloud API that predates the receipt device refuses it with 422, so a receipt with a device
 * that gets 422 is sent once more without it: the readiness time is never lost to the device.
 * `onDeviceRefused` runs before that retry, so the caller can save the receipt without the device
 * and a later attempt sends the time alone. The retry drops the receipt only on a final 4xx.
 */
export async function postCloudReadinessReceipt(
  access: CloudAccess,
  id: string,
  key: string,
  elapsedMs: number | null,
  device?: CloudReceiptDevice,
  onDeviceRefused?: () => Promise<void>,
): Promise<ReadinessReceiptOutcome> {
  if (!isSessionId(id)) throw invalidSession();
  assertSafeAllocationId(id, access);
  const status = await sendReadinessReceipt(access, id, key, { elapsedMs, device });
  if (status === 422 && device) {
    await onDeviceRefused?.();
    const fallback = await sendReadinessReceipt(access, id, key, { elapsedMs });
    if (isFinalClientError(fallback)) return 'rejected';
    return readinessReceiptOutcome(fallback);
  }
  return readinessReceiptOutcome(status);
}

function readinessReceiptOutcome(status: number | undefined): ReadinessReceiptOutcome {
  if (status === 204 || status === 200) return 'accepted';
  if (status === 404 || status === 409 || status === 422) return 'rejected';
  return 'unconfirmed';
}

/** A 4xx that a later attempt cannot change: not a timeout (408) or a rate limit (429). */
function isFinalClientError(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** The status of one receipt post, or nothing when no answer arrived. */
async function sendReadinessReceipt(
  access: CloudAccess,
  id: string,
  key: string,
  receipt: { elapsedMs: number | null; device?: CloudReceiptDevice },
): Promise<number | undefined> {
  try {
    const response = await fetchCloudApi(
      new URL(`${SESSIONS_PATH}/${id}/readiness`, access.cloudBaseUrl),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${access.accessToken}`,
          'content-type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          elapsedMs: receipt.elapsedMs,
          ...(receipt.device ? { device: receipt.device } : {}),
        }),
        signal: AbortSignal.timeout(READINESS_RECEIPT_TIMEOUT_MS),
      },
    );
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  } catch {
    return undefined;
  }
}
