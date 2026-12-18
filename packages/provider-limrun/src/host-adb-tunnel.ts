import type { LimrunRuntimeDependencies } from './runtime-dependencies.ts';
import { requireSuccessfulLimrunAndroidAdb, runLimrunAndroidAdbCommand } from './android.ts';

export type LimrunHostAdbTunnel = Awaited<
  ReturnType<typeof import('@limrun/api/tunnel').startTcpTunnel>
>;

type PublishedLimrunHostAdbTunnel = Readonly<{
  tunnel: LimrunHostAdbTunnel;
  serial: string;
  /** Ends the host exclusion of the serial. Run it after the disconnect. */
  releaseHostSerial: () => void;
}>;

/**
 * Raises a tunnel to an instance's adb endpoint and publishes it on the host adb server. The serial
 * is excluded from host discovery and host use before `adb connect` publishes it, so no host caller
 * can select the lease's device; the owner releases the exclusion after its disconnect. A `retired`
 * owner gets the tunnel back unpublished, so it can still end it.
 */
export async function publishLimrunHostAdbTunnel(options: {
  adbUrl: string;
  token: string;
  dependencies: Pick<LimrunRuntimeDependencies, 'android' | 'host'>;
  retired?: () => boolean;
}): Promise<PublishedLimrunHostAdbTunnel> {
  const { adbUrl, token, dependencies } = options;
  const { startTcpTunnel } = await import('@limrun/api/tunnel');
  let tunnel: LimrunHostAdbTunnel;
  try {
    tunnel = await startTcpTunnel(adbUrl, token, '127.0.0.1', 0, { logLevel: 'none' });
  } catch (error) {
    const { scrubInstanceCommandFailure } = await import('./instance-error-scrubbing.ts');
    throw scrubInstanceCommandFailure(error, [token]);
  }
  const serial = `${tunnel.address.address}:${tunnel.address.port}`;
  const releaseHostSerial = dependencies.android.excludeHostSerial(serial);
  const published = { tunnel, serial, releaseHostSerial };
  if (options.retired?.()) return published;
  const connect = dependencies.android.hostAdbInvocation(['connect', serial]);
  try {
    const result = await runLimrunAndroidAdbCommand(dependencies, token, connect, {
      timeoutMs: 30_000,
    });
    await requireSuccessfulLimrunAndroidAdb(connect, result, false, dependencies);
  } catch (error) {
    try {
      tunnel.close();
    } finally {
      releaseHostSerial();
    }
    throw error;
  }
  return published;
}
