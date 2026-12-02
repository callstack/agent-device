import { readRemoteConnectionState } from '@agent-device/remote/remote-connection-state';
import { connectionIdentityDigests } from '@agent-device/kernel/connection-identity';
import type { CliFlags } from '@agent-device/contracts/command';

/** The client ID that stands for `parts`. `stored` is kept when an earlier build derived it from them. */
export function buildConnectClientId(parts: Array<string | undefined>, stored?: string): string {
  const digests = connectionIdentityDigests(parts);
  return stored === digests.earlier ? digests.earlier : digests.current;
}

/**
 * The client ID a generated profile gives the requested session. A reconnect keeps the one the
 * session's own saved connection holds; `--force` replaces that connection and derives it again.
 */
export function buildSessionClientId(
  connect: { stateDir: string; flags: Pick<CliFlags, 'session' | 'force'> },
  parts: Array<string | undefined>,
): string {
  const { session, force } = connect.flags;
  const stored =
    session === undefined || force
      ? undefined
      : readRemoteConnectionState({ stateDir: connect.stateDir, session });
  return buildConnectClientId(parts, stored?.clientId);
}
