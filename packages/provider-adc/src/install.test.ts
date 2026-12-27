import { truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mkdtempForTest } from '@agent-device/test-kit';
import { expect, it, vi } from 'vitest';
import { adcInstaller } from './install.ts';

it.each([
  [12, 120_000],
  [24 * 1024, 234_800],
  [498 * 1024, 300_000],
])('budgets an ADC install for a %i KiB APK', async (sizeKiB, timeoutMs) => {
  const apk = path.join(await mkdtempForTest('adc-install-'), 'app.apk');
  await writeFile(apk, '');
  await truncate(apk, sizeKiB * 1024);
  const exec = vi.fn();
  const signal = new AbortController().signal;
  const artifact = { installablePath: apk, packageName: 'org.example', cleanup: vi.fn() };
  await expect(adcInstaller({ exec })(artifact, signal)).resolves.toEqual({
    packageName: artifact.packageName,
  });
  expect(exec).toHaveBeenCalledExactlyOnceWith(['install', '-r', apk], { signal, timeoutMs });
});

it('refuses app bundles before accessing the file or starting adb', async () => {
  const exec = vi.fn();
  await expect(
    adcInstaller({ exec })(
      { installablePath: 'app.AAB', cleanup: vi.fn() },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  expect(exec).not.toHaveBeenCalled();
});
