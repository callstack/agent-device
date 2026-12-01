import fs from 'node:fs';

const RETRY_DELAY_MS = 30_000;

export function removeStagedUpload(tempDir: string, releaseReservation?: () => void): void {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    retryRemoval(tempDir, releaseReservation);
    return;
  }
  releaseReservation?.();
}

export async function removeStagedUploadAsync(
  tempDir: string,
  releaseReservation: () => void,
): Promise<void> {
  try {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  } catch (error) {
    retryRemoval(tempDir, releaseReservation);
    throw error;
  }
  releaseReservation();
}

function retryRemoval(tempDir: string, releaseReservation?: () => void): void {
  setTimeout(() => removeStagedUpload(tempDir, releaseReservation), RETRY_DELAY_MS).unref();
}
