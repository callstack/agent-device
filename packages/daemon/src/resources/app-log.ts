import {
  resetAppLogIdentity,
  resolveAppLogRedactionPatterns,
} from '@agent-device/capture-kit/app-log-files';
import {
  appLogRedactionIncompleteError,
  redactAppLogTextsBounded,
} from '@agent-device/capture-kit/bounded-redaction';
import fs from 'node:fs';
import path from 'node:path';
import {
  openVerifiedFileForAppend,
  openVerifiedFileForRead,
  openVerifiedFileForTruncate,
} from '@agent-device/host-kit/file';

export function getAppLogPathMetadata(outPath: string): {
  exists: boolean;
  sizeBytes: number;
  modifiedAt?: string;
} {
  const descriptor = openVerifiedFileForRead(outPath);
  if (descriptor === undefined) return { exists: false, sizeBytes: 0 };
  try {
    const stats = fs.fstatSync(descriptor);
    return {
      exists: true,
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Appends without rotating. An open `logs start` stream holds a descriptor on this file and rotates
 * it as it writes; a rotation from here would leave that stream writing its next lines into the
 * rotated file, after a reader had moved past it.
 */
export async function appendAppLogMarker(
  outPath: string,
  marker: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  // Only the marker text is redactable: the header and record terminator are framing that the
  // app-log readers depend on. Redaction runs before any directory or file is created, in the
  // bounded worker: a marker whose redaction cannot finish is refused, never appended as given.
  const redacted = (
    await redactAppLogTextsBounded(
      [{ text: `${marker.trim() || 'marker'}\n`, complete: true }],
      resolveAppLogRedactionPatterns(env),
    )
  )?.[0];
  if (redacted === undefined) throw appLogRedactionIncompleteError();
  const line = `[agent-device][mark][${new Date().toISOString()}] ${redacted.text.replace(/\n$/, '')}\n`;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const descriptor = openVerifiedFileForAppend(outPath);
  try {
    fs.writeFileSync(descriptor, line, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

export function clearAppLogFiles(outPath: string): {
  path: string;
  cleared: boolean;
  removedRotatedFiles: number;
} {
  const dir = path.dirname(outPath);
  const base = path.basename(outPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  // Before the files go, so a cursor issued for them never resolves into what is written next.
  resetAppLogIdentity(outPath);
  const descriptor = openVerifiedFileForTruncate(outPath);
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  let removedRotatedFiles = 0;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.startsWith(`${base}.`)) continue;
    const suffix = entry.slice(base.length + 1);
    if (!/^\d+$/.test(suffix)) continue;
    try {
      fs.unlinkSync(path.join(dir, entry));
      removedRotatedFiles += 1;
    } catch {
      // best-effort cleanup
    }
  }
  return { path: outPath, cleared: true, removedRotatedFiles };
}
