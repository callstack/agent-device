import { stripVTControlCharacters } from 'node:util';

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

/**
 * Known device facts, as the receipt sends them, the record keeps them, and `connect` prints them,
 * or nothing when none is known. One normalization serves all three, and it is idempotent.
 */
export function cloudReceiptDevice(facts: {
  model?: unknown;
  osVersion?: unknown;
}): CloudReceiptDevice | undefined {
  const model = receiptDeviceValue(facts.model);
  const osVersion = receiptDeviceValue(facts.osVersion);
  if (model === undefined && osVersion === undefined) return undefined;
  return { ...(model ? { model } : {}), ...(osVersion ? { osVersion } : {}) };
}

/**
 * An untrusted device string without escape sequences, control characters or lone surrogates,
 * cut at a code point boundary to at most 100 UTF-16 units, then trimmed. Empty is unknown.
 */
function receiptDeviceValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cut = '';
  for (const codePoint of stripVTControlCharacters(value)) {
    const code = codePoint.codePointAt(0) ?? 0;
    if (isLoneSurrogate(code)) continue;
    const kept = isControlCharacter(code) ? ' ' : codePoint;
    if (cut.length + kept.length > RECEIPT_DEVICE_VALUE_MAX) break;
    cut += kept;
  }
  return cut.trim() || undefined;
}

/** C0 and C1 control characters, including DEL. */
function isControlCharacter(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** Iteration yields a surrogate code unit on its own only when it has no partner. */
function isLoneSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}
