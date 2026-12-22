import { stat } from 'node:fs/promises';
import type { AppDeploymentInstaller } from '@agent-device/contracts/app-deployment-runtime';
import type { AndroidAdbProvider } from '@agent-device/platform-android/mechanics';
import { AppError } from '@agent-device/kernel/errors';

export function adcInstaller(adb: AndroidAdbProvider): AppDeploymentInstaller {
  return async (artifact, signal) => {
    const apk = artifact.installablePath;
    if (apk.toLowerCase().endsWith('.aab')) {
      throw new AppError('UNSUPPORTED_OPERATION', 'Install an APK on the ADC device.');
    }
    const { size } = await stat(apk);
    signal.throwIfAborted();
    // Without delayed ACKs a relay can transfer only about 120 KiB/s. Allow
    // another 30 s for Android verification. Stay within the 320 s deploy reserve.
    const transferMs = Math.ceil((size * 1000) / (120 * 1024));
    const timeoutMs = Math.min(300_000, Math.max(120_000, transferMs + 30_000));
    await adb.exec(['install', '-r', apk], { signal, timeoutMs });
    return { packageName: artifact.packageName };
  };
}
