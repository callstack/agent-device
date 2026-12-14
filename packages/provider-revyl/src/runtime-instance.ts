import { providerRuntimeInstance } from '@agent-device/contracts/platform-runtime';
import { REVYL_PROVIDER } from './device.ts';
import { REVYL_DEFAULT_BACKEND_URL } from './credentials.ts';
import { resolveRevylBackendUrl } from './revyl-client.ts';

/**
 * The stable identity of one Revyl runtime, and so of one owner: one per account and origin. The
 * instance travels into diagnostics, so `providerRuntimeInstance` digests the principal, never carries it.
 */
export function resolveRevylRuntimeInstance(
  options: Readonly<{ apiKey: string; backendUrl?: string } | { attachedRoute: string }>,
): string {
  // An attached runtime drives the one session its route or device proxy names.
  if ('attachedRoute' in options) {
    return providerRuntimeInstance(REVYL_PROVIDER, [['attachedRoute', options.attachedRoute]]);
  }
  return providerRuntimeInstance(REVYL_PROVIDER, [
    // The origin the client actually calls: `https://backend.revyl.ai/` and
    // `https://backend.revyl.ai` are one account, and must not become two owner identities.
    ['backendUrl', resolveRevylBackendUrl(options.backendUrl ?? REVYL_DEFAULT_BACKEND_URL)],
    ['apiKey', options.apiKey],
  ]);
}
