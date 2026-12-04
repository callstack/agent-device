const SESSION_LABEL_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The session name as a label for the cloud API, or nothing for a name outside the safe pattern.
 * The label stays out of the request fingerprint, so an existing connection keeps its intent.
 */
export function cloudSessionLabel(sessionName: string | undefined): { sessionName?: string } {
  return sessionName !== undefined && SESSION_LABEL_PATTERN.test(sessionName)
    ? { sessionName }
    : {};
}

/** The device a hosted session was granted, as the readiness receipt reports it. */
export type CloudReceiptDevice = { model?: string; osVersion?: string };

const RECEIPT_DEVICE_VALUE_MAX = 100;

/** Known device facts, trimmed and cut to the receipt limit, or nothing when none is known. */
export function cloudReceiptDevice(facts: {
  model?: unknown;
  osVersion?: unknown;
}): CloudReceiptDevice | undefined {
  const model = receiptDeviceValue(facts.model);
  const osVersion = receiptDeviceValue(facts.osVersion);
  if (model === undefined && osVersion === undefined) return undefined;
  return { ...(model ? { model } : {}), ...(osVersion ? { osVersion } : {}) };
}

function receiptDeviceValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const cut = trimmed.slice(0, RECEIPT_DEVICE_VALUE_MAX);
  // Never end on half of a surrogate pair.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
