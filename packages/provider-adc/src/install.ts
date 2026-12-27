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
    // Budget 120 KiB/s for margin below the roughly 159 KiB/s measured
    // without delayed ACKs in #5820. Allow 30 s for Android verification.
    const transferMs = Math.ceil((size * 1000) / (120 * 1024));
    const timeoutMs = Math.min(300_000, Math.max(120_000, transferMs + 30_000));
    await adb.exec(['install', '-r', apk], { signal, timeoutMs });
    return { packageName: artifact.packageName };
  };
}
