import { credentialTransportRefusal } from '@agent-device/contracts/credential-transport';
import type { EnvMap } from '@agent-device/kernel/source-value';

/** Refuse an insecure credential destination before the sender opens a connection. */
export function admitCredentialDestination(
  url: string,
  env: Readonly<EnvMap>,
  hint?: string,
): void {
  const refusal = credentialTransportRefusal(url, env, hint);
  if (refusal) throw refusal;
}
