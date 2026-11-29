import type { ScreenRecordingRuntimeHost } from '@agent-device/contracts/screen-recording-runtime-host';

/**
 * The recording files a stop moves between host paths, held where the output host would hold them.
 *
 * A copy with no source fails here the way it fails on a real volume, so a stop that names a path it
 * never wrote cannot pass. A backend that produces several files for one recording, or that mirrors the
 * export for its client, copies each of them through this model and is checked the same way.
 */
export function recordingFileStore(initial: Readonly<Record<string, string>> = {}): Readonly<{
  files: Map<string, string>;
  exists(filePath: string): boolean;
  outputs: ScreenRecordingRuntimeHost['outputs'];
}> {
  const files = new Map(Object.entries(initial));
  const missing = (filePath: string) => new Error(`ENOENT: no such file, copyfile '${filePath}'`);
  const copy = (from: string, to: string, exclusive?: boolean) => {
    const bytes = files.get(from);
    if (bytes === undefined) throw missing(from);
    if (exclusive && files.has(to))
      throw Object.assign(new Error(`EEXIST: file already exists, copyfile '${to}'`), {
        code: 'EEXIST',
      });
    files.set(to, bytes);
  };
  return {
    files,
    exists: (filePath) => files.has(filePath),
    outputs: {
      prepare: async (outputPath) => {
        files.delete(outputPath);
      },
      copy: async ({ from, to, exclusive }) => {
        copy(from, to, exclusive);
      },
      exists: async (filePath) => files.has(filePath),
      size: async (filePath) => files.get(filePath)?.length,
      remove: async (filePath) => {
        files.delete(filePath);
        return files.has(filePath) ? 'present' : 'removed';
      },
    },
  };
}
