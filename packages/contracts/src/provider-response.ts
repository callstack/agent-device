import type { ReasonTable } from '@agent-device/kernel/errors';

/** Why a provider response was rejected before its body was accepted. */
export const PROVIDER_RESPONSE_REASONS = {
  // A provider answered with more bytes than the response budget allows.
  tooLarge: { reason: 'provider_response_too_large' },
} as const satisfies ReasonTable<'provider response'>;
