import fs from 'node:fs';
import path from 'node:path';
import type { ScreenRecordingRuntimeHost } from '@agent-device/contracts/screen-recording-runtime-host';

export function createScreenRecordingOutputHost(): ScreenRecordingRuntimeHost['outputs'] {
  return Object.freeze({
    prepare: async (outputPath: string) => {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.rmSync(outputPath, { force: true });
    },
    copy: async ({ from, to, exclusive }) => {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // No force, no silent skip: copying a recording that is not there is the failure the stop
      // reports. An exclusive copy refuses a file already at `to`; a copy cut short leaves a partial
      // file there, which only the caller that journaled `to` may remove.
      fs.copyFileSync(from, to, exclusive ? fs.constants.COPYFILE_EXCL : 0);
    },
    exists: async (filePath) => pathExists(filePath),
    size: async (filePath) => {
      try {
        return fs.statSync(filePath).size;
      } catch {
        return undefined;
      }
    },
    remove: async (filePath) => {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        return 'present';
      }
      return pathExists(filePath) ? 'present' : 'removed';
    },
  });
}

/** A dangling symlink is a path someone claimed, so it reads as present. */
function pathExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}
