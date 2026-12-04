import fs from 'node:fs';
import { vi } from 'vitest';

/**
 * Answers the identity reader's `/proc/<pid>` reads, blocking and off the event loop, with nothing, so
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

// Only per-process files are refused. The boot ID and `/proc/self/status` still answer, so a guard
// can still prove which PID namespace its holder shares with this process.
function refuseProcRead(path: unknown): void {
  if (/^\/proc\/\d+\//.test(String(path))) {
    throw Object.assign(new Error('proc is unavailable in the ps fixture'), { code: 'ENOENT' });
  }
}
