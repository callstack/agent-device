import type { HostEnvironment } from '@agent-device/kernel/source-value';

/**
 * Binds the resolved identity reader for this process, once: the first daemon request from any
 * route — the CLI's, MCP's or the SDK's — resolves the installed plugin before that request's
 * startup or attach reads, and every later request shares the promise. A home without a selection
 * binds nothing, and the process table answers.
 */
let binding: Promise<void> | undefined;

export function bindProcessIdentityReader(host: Pick<HostEnvironment, 'env'>): Promise<void> {
  binding ??= (async () => {
    const { bindDaemonIdentityReader } = await import('@agent-device/plugins/plugin-sync');
    await bindDaemonIdentityReader(host.env);
  })();
  return binding;
}