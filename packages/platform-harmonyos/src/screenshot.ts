import { randomUUID } from 'node:crypto';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { readHostBinaryFile } from '@agent-device/host-kit/host-file';
import type { HarmonyHdcRunner } from './hdc.ts';

export async function screenshotHarmony(
  hdc: HarmonyHdcRunner,
  device: DeviceInfo,
  outPath: string,
): Promise<void> {
  const png = outPath.toLowerCase().endsWith('.png');
  const extension = png ? 'png' : 'jpeg';
  const remotePath = `/data/local/tmp/agent-device-screen-${randomUUID()}.${extension}`;
  try {
    const command = png
      ? ['uitest', 'screenCap', '-p', remotePath]
      : ['snapshot_display', '-f', remotePath];
    await hdc.runShell(device, command, {
      timeoutMs: 15_000,
    });
    await hdc.run(device, ['file', 'recv', remotePath, outPath], { timeoutMs: 15_000 });
    const data = await readHostBinaryFile(outPath);
    const signature = png ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] : [0xff, 0xd8, 0xff];
    if (!signature.every((byte, index) => data[index] === byte)) {
      throw new AppError(
        'COMMAND_FAILED',
        `HarmonyOS screenshot is not a ${extension.toUpperCase()} file`,
      );
    }
  } finally {
    await hdc.runShell(device, ['rm', '-f', remotePath], { allowFailure: true }).catch(() => {});
  }
}
