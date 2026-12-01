import { errorResponse, type DaemonResponse } from '@agent-device/kernel/contracts';
import { CAPTURE_IDENTITY_REASONS } from '@agent-device/kernel/errors';

type CaptureKind = 'trace' | 'native perf';
type CaptureRefusal = 'already-active' | 'mismatch';

const messages = {
  trace: {
    'already-active': 'trace already in progress',
    mismatch: 'trace capture identity changed',
  },
  'native perf': {
    'already-active': 'native perf capture already in progress',
    mismatch: 'native perf capture identity changed',
  },
} as const;

export function captureIdentityRefusal(
  kind: CaptureKind,
  refusal: CaptureRefusal,
  clientCaptureId?: string,
): DaemonResponse {
  return errorResponse('INVALID_ARGS', messages[kind][refusal], {
    reason:
      refusal === 'already-active'
        ? CAPTURE_IDENTITY_REASONS.alreadyActive.reason
        : CAPTURE_IDENTITY_REASONS.mismatch.reason,
    ...(refusal === 'already-active' ? { clientCaptureId } : {}),
  });
}
