import type { ScrollCommandResult } from '@agent-device/contracts/scroll-command';

/** A pass-counted scroll that stops on its first capture sends no gesture. */
export function dispatchedGesture(command: string, data: Record<string, unknown> | void): boolean {
  if (command !== 'scroll' || !data) return true;
  return (data as ScrollCommandResult).passes !== 0;
}
