import fs from 'node:fs';
import { setTimeout } from 'node:timers/promises';

/**
 * Source for a probe process that writes the JSON of `valueSource` to `file`. The rename makes the
 * file appear with its complete content, so a reader that polls for it never sees a partial write.
 */
export function announceFileSource(file: string, valueSource: string): string {
  const partial = JSON.stringify(`${file}.partial`);
  return `{ const fs = require('node:fs'); fs.writeFileSync(${partial}, JSON.stringify(${valueSource})); fs.renameSync(${partial}, ${JSON.stringify(file)}); }`;
}

const POLL_INTERVAL_MS = 10;

/** Waits for at least `timeoutMs` until `file` exists, then fails. */
export async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  for (let waitedMs = 0; waitedMs < timeoutMs; waitedMs += POLL_INTERVAL_MS) {
    if (fs.existsSync(file)) return;
    await setTimeout(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for ${file}`);
}
