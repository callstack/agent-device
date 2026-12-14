import { AppError } from '@agent-device/kernel/errors';
import type { RemoteDaemonHealth } from './daemon-client-transport.ts';

export function readRemoteHealthRefusal(statusCode: number, body: string): AppError | undefined {
  if (statusCode !== 400) return undefined;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (
      parsed.ok === false &&
      parsed.code === 'INVALID_ARGS' &&
      typeof parsed.error === 'string' &&
      typeof parsed.details === 'object' &&
      parsed.details !== null &&
      'reason' in parsed.details &&
      parsed.details.reason === 'insecure_credential_transport'
    ) {
      return new AppError('INVALID_ARGS', parsed.error, {
        reason: parsed.details.reason,
        hint: typeof parsed.hint === 'string' ? parsed.hint : undefined,
        dispatched: 'no',
      });
    }
  } catch {
    return undefined;
  }
}

export function unreachableDaemonHealth(
  timeoutSignal: AbortSignal,
  deadline: number,
): RemoteDaemonHealth {
  return healthProbeExpired(timeoutSignal, deadline)
    ? { reachable: false, timedOut: true }
    : { reachable: false };
}

export function healthProbeExpired(signal: AbortSignal, deadline: number): boolean {
  return signal.aborted || performance.now() >= deadline;
}
