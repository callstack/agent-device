import { credentialTransportRefusal } from '@agent-device/contracts/credential-transport';
import type { EnvMap } from '@agent-device/kernel/source-value';

/** Refuse a configured credential destination unless it uses HTTPS or loopback HTTP. */
export function admitCredentialDestination(
  url: string,
  env: Readonly<EnvMap>,
  hint?: string,
): void {
  const refusal = credentialTransportRefusal(url, env, hint);
  if (refusal) throw refusal;
}
