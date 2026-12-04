import fs from 'node:fs';
import { vi } from 'vitest';

/**
 * Answers the identity reader's `/proc` reads, blocking and off the event loop, with nothing, so
 * these files' `ps` doubles are the only evidence. The reader prefers one `/proc/<pid>/stat` read
 * over the `ps` row it parses, so on a runner whose pid space has reached a fixture pid, the host's
 * real state answered instead of the double and the case saw a lifetime nobody wrote.
 *
 * The blocking reads of the PID namespace proof still answer, so a guard holder this process can
 * judge stays judgeable. Every off-loop `/proc` read is refused, so no real I/O outlives a fake clock.
 */
export function mockLinuxProcessStatAbsent(): void {
  const { readFileSync } = fs;
  const { readFile } = fs.promises;
  vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
    if (!PID_NAMESPACE_PROOF_PATHS.has(String(path))) refuseProcRead(path);
    return readFileSync(path, options);
  });
  vi.spyOn(fs.promises, 'readFile').mockImplementation(async (path, options) => {
    refuseProcRead(path);
    return await readFile(path, options);
  });
}

const PID_NAMESPACE_PROOF_PATHS: ReadonlySet<string> = new Set([
  '/proc/self/status',
  '/proc/sys/kernel/random/boot_id',
]);

function refuseProcRead(path: unknown): void {
  if (String(path).startsWith('/proc/')) {
    throw Object.assign(new Error('proc is unavailable in the ps fixture'), { code: 'ENOENT' });
  }
}
