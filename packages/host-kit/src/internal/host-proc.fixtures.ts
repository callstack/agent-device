import fs from 'node:fs';
import { vi } from 'vitest';

/**
 * Answers the identity reader's `/proc` reads, blocking and off the event loop, with nothing, so
 * these files' `ps` doubles are the only evidence. The reader prefers one `/proc/<pid>/stat` read
 * over the `ps` row it parses, so on a runner whose pid space has reached a fixture pid, the host's
 * real state answered instead of the double and the case saw a lifetime nobody wrote.
 */
export function mockLinuxProcessStatAbsent(): void {
  const { readFileSync } = fs;
  const { readFile } = fs.promises;
  vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
    refuseProcRead(path);
    return readFileSync(path, options);
  });
  vi.spyOn(fs.promises, 'readFile').mockImplementation(async (path, options) => {
    refuseProcRead(path);
    return await readFile(path, options);
  });
}

function refuseProcRead(path: unknown): void {
  if (String(path).startsWith('/proc/')) {
    throw Object.assign(new Error('proc is unavailable in the ps fixture'), { code: 'ENOENT' });
  }
}
