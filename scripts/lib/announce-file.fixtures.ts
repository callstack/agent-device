/**
 * Source for a probe process that writes the JSON of `valueSource` to `file`. The rename makes the
 * file appear with its complete content, so a reader that polls for it never sees a partial write.
 */
export function announceFileSource(file: string, valueSource: string): string {
  const partial = JSON.stringify(`${file}.partial`);
  return `{ const fs = require('node:fs'); fs.writeFileSync(${partial}, JSON.stringify(${valueSource})); fs.renameSync(${partial}, ${JSON.stringify(file)}); }`;
}
